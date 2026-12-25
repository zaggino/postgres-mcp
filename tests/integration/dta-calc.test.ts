import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { errorMessage } from '../../src/errors.ts';
import { DatabaseTuningAdvisor } from '../../src/index/dta-calc.ts';
import type { WorkloadQuery as AdvisorWorkloadQuery } from '../../src/index/index-opt-base.ts';
import { IndexTuningResult } from '../../src/index/index-opt-base.ts';
import { SqlBindParams } from '../../src/sql/bind-params.ts';
import { CatalogColumns } from '../../src/sql/catalog-columns.ts';
import * as cell from '../../src/sql/cells.ts';
import { collectColumns } from '../../src/sql/column-collector.ts';
import { AstNode, parseSql } from '../../src/sql/pg-ast.ts';
import { QueryValidationError } from '../../src/sql/query-validator.ts';
import type { SqlExecutor } from '../../src/sql/safe-sql.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { SqlDriver } from '../../src/sql/sql-driver.ts';
import { describeWithPostgres } from '../support/postgres.ts';
import { restrictedDriver } from '../support/restricted.ts';

interface WorkloadQuery {
  calls: number;
  query: string;
}

/** Sequential calls: the statements share one workload and must run in order. */
async function runRepeatedly(sqlDriver: SqlDriver, query: string, times: number): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await queryRows(sqlDriver, query);
  }
}

/** The columns each table of a statement is read for, sorted by name. */
async function usedColumns(driver: SqlExecutor, sql: string): Promise<Record<string, string[]>> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`Cannot parse: ${sql}`);
  }
  const columns = await collectColumns(stmt, new CatalogColumns(driver));
  return Object.fromEntries([...columns].map(([table, roles]) => [table, [...roles.keys()].sort()]));
}

/** Set up test tables with sample data. */
async function setupTestTables(sqlDriver: SqlDriver): Promise<void> {
  // Create users table
  await queryRows(
    sqlDriver,
    `
    DROP TABLE IF EXISTS orders;
    DROP TABLE IF EXISTS users;

    CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100),
        email VARCHAR(100),
        status VARCHAR(20),
        age INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
    )
    `
  );

  // Create orders table with foreign key
  await queryRows(
    sqlDriver,
    `
    CREATE TABLE orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        order_date TIMESTAMP DEFAULT NOW(),
        amount DECIMAL(10, 2),
        status VARCHAR(20)
    )
    `
  );

  // Insert sample data - users
  await queryRows(
    sqlDriver,
    `
    INSERT INTO users (id, name, email, status, age)
    SELECT
        i,
        'User ' || i,
        'user' || i || '@example.com',
        CASE WHEN i % 3 = 0 THEN 'active' WHEN i % 3 = 1 THEN 'inactive' ELSE 'pending' END,
        20 + (i % 50)
    FROM generate_series(1, 10000) i
    `
  );

  // Insert sample data - orders with DETERMINISTIC values, not random
  await queryRows(
    sqlDriver,
    `
    INSERT INTO orders (id, user_id, order_date, amount, status)
    SELECT
        i,
        1 + ((i-1) % 10000),  -- Deterministic user_id mapping
        CURRENT_DATE - ((i % 365) || ' days')::interval,  -- Deterministic date
        (i % 1000)::decimal(10,2),  -- Deterministic amount
        CASE WHEN i % 10 < 7 THEN 'completed' ELSE 'pending' END  -- Deterministic status
    FROM generate_series(1, 50000) i
    `
  );

  // Analyze tables to update statistics
  await queryRows(sqlDriver, 'ANALYZE users, orders');
}

async function cleanupTestTables(sqlDriver: SqlDriver): Promise<void> {
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS orders');
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS users');
}

describeWithPostgres('database tuning advisor', (postgres) => {
  let sqlDriver: SqlDriver;

  beforeEach(async () => {
    sqlDriver = new SqlDriver({ engineUrl: postgres.connectionString() });

    // Verify connection
    const result = await queryRows(sqlDriver, 'SELECT 1');
    if (result.length === 0) {
      throw new Error('SELECT 1 returned no rows');
    }

    // Create the extensions if needed
    await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
    await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS hypopg');
  });

  afterEach(async () => {
    await sqlDriver.conn?.close();
  });

  /** Create a DatabaseTuningAdvisor with reasonable settings for testing. */
  async function createDta(): Promise<DatabaseTuningAdvisor> {
    // Reset HypoPG to clean state
    await queryRows(sqlDriver, 'SELECT hypopg_reset()');

    return new DatabaseTuningAdvisor(sqlDriver, {
      budgetMb: 100,
      maxRuntimeSeconds: 120,
      maxIndexWidth: 3,
    });
  }

  test('recommends useful indexes for a join order benchmark style workload', async () => {
    await setupTestTables(sqlDriver);
    const dta = await createDta();

    try {
      // Set up JOB-like schema (simplified movie database)
      await queryRows(
        sqlDriver,
        `
        DROP TABLE IF EXISTS movie_cast;
        DROP TABLE IF EXISTS movie_companies;
        DROP TABLE IF EXISTS movie_genres;
        DROP TABLE IF EXISTS movies;
        DROP TABLE IF EXISTS actors;
        DROP TABLE IF EXISTS companies;
        DROP TABLE IF EXISTS genres;

        CREATE TABLE movies (
            id SERIAL PRIMARY KEY,
            title VARCHAR(200),
            year INTEGER,
            rating FLOAT,
            votes INTEGER
        );

        CREATE TABLE actors (
            id SERIAL PRIMARY KEY,
            name VARCHAR(100),
            gender CHAR(1),
            birth_year INTEGER
        );

        CREATE TABLE movie_cast (
            movie_id INTEGER REFERENCES movies(id),
            actor_id INTEGER REFERENCES actors(id),
            role VARCHAR(100),
            PRIMARY KEY (movie_id, actor_id, role)
        );

        CREATE TABLE companies (
            id SERIAL PRIMARY KEY,
            name VARCHAR(100),
            country VARCHAR(50)
        );

        CREATE TABLE movie_companies (
            movie_id INTEGER REFERENCES movies(id),
            company_id INTEGER REFERENCES companies(id),
            production_role VARCHAR(50),
            PRIMARY KEY (movie_id, company_id, production_role)
        );

        CREATE TABLE genres (
            id SERIAL PRIMARY KEY,
            name VARCHAR(50)
        );

        CREATE TABLE movie_genres (
            movie_id INTEGER REFERENCES movies(id),
            genre_id INTEGER REFERENCES genres(id),
            PRIMARY KEY (movie_id, genre_id)
        );
        `
      );

      // Insert sample data with DETERMINISTIC values instead of random
      await queryRows(
        sqlDriver,
        `
        -- Insert genres
        INSERT INTO genres (id, name) VALUES
            (1, 'Action'), (2, 'Comedy'), (3, 'Drama'), (4, 'Sci-Fi'), (5, 'Thriller');

        -- Insert companies
        INSERT INTO companies (id, name, country) VALUES
            (1, 'Universal', 'USA'),
            (2, 'Warner Bros', 'USA'),
            (3, 'Paramount', 'USA'),
            (4, 'Sony Pictures', 'USA'),
            (5, 'Disney', 'USA');

        -- Insert movies with deterministic values
        INSERT INTO movies (id, title, year, rating, votes)
        SELECT
            i,
            'Movie Title ' || i,
            (2000 + (i % 22)),
            (5.0 + ((i % 10) * 0.5)),  -- deterministic rating from 5.0 to 9.5
            (1000 + ((i % 100) * 1000))  -- deterministic votes
        FROM generate_series(1, 10000) i;

        -- Insert actors
        INSERT INTO actors (id, name, gender, birth_year)
        SELECT
            i,
            'Actor ' || i,
            CASE WHEN i % 2 = 0 THEN 'M' ELSE 'F' END,
            (1950 + (i % 50))
        FROM generate_series(1, 5000) i;

        -- Insert movie_cast
        INSERT INTO movie_cast (movie_id, actor_id, role)
        SELECT
            movie_id,
            actor_id,
            'Role ' || (movie_id % 10)
        FROM (
            SELECT
                movie_id,
                actor_id,
                ROW_NUMBER() OVER (PARTITION BY movie_id ORDER BY actor_id) as rn
            FROM (
                SELECT
                    movies.id as movie_id,
                    actors.id as actor_id
                FROM movies
                CROSS JOIN actors
                WHERE (movies.id + actors.id) % 50 = 0
            ) as movie_actors
        ) as numbered_roles
        WHERE rn <= 5;  -- Up to 5 actors per movie

        -- Insert movie_companies
        INSERT INTO movie_companies (movie_id, company_id, production_role)
        SELECT
            movie_id,
            1 + (movie_id % 5), -- Distribute across 5 companies
            CASE (movie_id % 3)
                WHEN 0 THEN 'Production'
                WHEN 1 THEN 'Distribution'
                ELSE 'Marketing'
            END
        FROM (SELECT id as movie_id FROM movies) as m;

        -- Insert movie_genres (each movie gets 1-3 genres)
        INSERT INTO movie_genres (movie_id, genre_id)
        SELECT DISTINCT
            movie_id,
            genre_id
        FROM (
            SELECT
                m.id as movie_id,
                1 + (m.id % 5) as genre_id
            FROM movies m
            UNION ALL
            SELECT
                m.id as movie_id,
                1 + ((m.id + 2) % 5) as genre_id
            FROM movies m
            WHERE m.id % 2 = 0
            UNION ALL
            SELECT
                m.id as movie_id,
                1 + ((m.id + 4) % 5) as genre_id
            FROM movies m
            WHERE m.id % 3 = 0
        ) as movie_genre_assignment;
        `
      );

      // Force a thorough ANALYZE to ensure consistent statistics
      await queryRows(
        sqlDriver,
        'ANALYZE VERBOSE movies, actors, movie_cast, companies, movie_companies, genres, movie_genres'
      );

      // Define JOB-style queries. Each filters on a value that matches a handful of rows
      // (one actor, one title), so the join columns are worth indexing; the aggregate
      // queries over whole tables are left out because their cost would dwarf every index gain.
      const jobQueries: WorkloadQuery[] = [
        {
          query: `
                SELECT m.title
                FROM movies m
                JOIN movie_cast mc ON m.id = mc.movie_id
                WHERE mc.actor_id = 150 AND m.year > 2010
                `,
          calls: 30,
        },
        {
          query: `
                SELECT m.title, g.name
                FROM movies m
                JOIN movie_genres mg ON m.id = mg.movie_id
                JOIN genres g ON mg.genre_id = g.id
                WHERE m.title = 'Movie Title 4242' AND g.name = 'Action'
                `,
          calls: 25,
        },
        {
          query: `
                SELECT a.name, mc.movie_id
                FROM actors a
                JOIN movie_cast mc ON a.id = mc.actor_id
                WHERE a.name = 'Actor 150'
                `,
          calls: 20,
        },
      ];

      // Clear pg_stat_statements
      await queryRows(sqlDriver, 'SELECT pg_stat_statements_reset()');

      // Execute JOB workload multiple times to ensure stable stats
      for (let i = 0; i < 2; i += 1) {
        // Run twice to ensure stable statistics
        for (const q of jobQueries) {
          await runRepeatedly(sqlDriver, q.query, q.calls);
        }
      }

      // Write workload to temp file with a unique name to avoid collisions
      const workDir = mkdtempSync(join(tmpdir(), 'job-workload-'));
      const sqlFilePath = join(workDir, `job_workload_queries_${process.pid}.sql`);
      writeFileSync(sqlFilePath, `${jobQueries.map((q) => q.query).join(';\n\n')};`);

      try {
        // Analyze the workload with relaxed thresholds
        const session = await dta.analyzeWorkload({
          sqlFile: sqlFilePath,
          minCalls: 1, // Lower threshold to ensure queries are considered
          minAvgTimeMs: 0.1, // Lower threshold to ensure queries are considered
        });

        // Check that we got recommendations
        expect(session).toBeInstanceOf(IndexTuningResult);

        expect(session.recommendations.length, 'No recommendations generated for the JOB workload').toBeGreaterThan(0);

        // Expected index patterns based on our JOB-style queries
        const expectedPatterns: [string, string][] = [
          ['movie_cast', 'actor_id'],
          ['movies', 'title'],
          ['actors', 'name'],
        ];

        // Check that our recommendations cover at least one expected pattern
        let foundPatterns = 0;
        for (const [table, column] of expectedPatterns) {
          if (session.recommendations.some((rec) => rec.index.table === table && rec.index.columns.includes(column))) {
            foundPatterns += 1;
          }
        }

        // We should find at least 1 of the expected patterns
        // Relaxed assertion - just need one useful recommendation
        expect(
          foundPatterns,
          `Found only ${foundPatterns} out of ${expectedPatterns.length} expected index patterns`
        ).toBeGreaterThanOrEqual(1);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    } finally {
      // Clean up tables in finally block to ensure cleanup even if test fails
      try {
        await queryRows(
          sqlDriver,
          `
        DROP TABLE IF EXISTS movie_genres;
        DROP TABLE IF EXISTS genres;
        DROP TABLE IF EXISTS movie_companies;
        DROP TABLE IF EXISTS companies;
        DROP TABLE IF EXISTS movie_cast;
        DROP TABLE IF EXISTS actors;
        DROP TABLE IF EXISTS movies;
        `
        );
      } finally {
        await cleanupTestTables(sqlDriver);
      }
    }
  });

  // oxlint-disable-next-line vitest/no-disabled-tests -- skipped upstream, kept one to one with the reason in the title
  test.skip('recommends multi-column indexes when appropriate (Skipping multi-column indexes test for now)', async () => {
    await setupTestTables(sqlDriver);
    const dta = await createDta();

    // Create test tables designed to benefit from multi-column indexes
    await queryRows(
      sqlDriver,
      `
    DROP TABLE IF EXISTS sales;
    DROP TABLE IF EXISTS customers;
    DROP TABLE IF EXISTS products;

    CREATE TABLE customers (
        id SERIAL PRIMARY KEY,
        region VARCHAR(50),
        city VARCHAR(100),
        age INTEGER,
        income_level VARCHAR(20),
        signup_date DATE
    );

    CREATE TABLE products (
        id SERIAL PRIMARY KEY,
        category VARCHAR(50),
        subcategory VARCHAR(50),
        price DECIMAL(10,2),
        availability BOOLEAN,
        launch_date DATE
    );

    CREATE TABLE sales (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER REFERENCES customers(id),
        product_id INTEGER REFERENCES products(id),
        sale_date DATE,
        quantity INTEGER,
        total_amount DECIMAL(12,2),
        payment_method VARCHAR(20),
        status VARCHAR(20)
    );
    `
    );

    // Create highly correlated data with strong patterns
    await queryRows(
      sqlDriver,
      `
    -- Insert customers with strong region-city correlation
    INSERT INTO customers (region, city, age, income_level, signup_date)
    SELECT
        CASE WHEN i % 4 = 0 THEN 'North'
             WHEN i % 4 = 1 THEN 'South'
             WHEN i % 4 = 2 THEN 'East'
             ELSE 'West' END,
        -- Make city strongly correlated with region (each region has specific cities)
        CASE WHEN i % 4 = 0 THEN (ARRAY['NYC', 'Boston', 'Chicago'])[1 + (i % 3)]
             WHEN i % 4 = 1 THEN (ARRAY['Miami', 'Dallas', 'Houston'])[1 + (i % 3)]
             WHEN i % 4 = 2 THEN (ARRAY['Philadelphia', 'DC', 'Atlanta'])[1 + (i % 3)]
             ELSE (ARRAY['LA', 'Seattle', 'Portland'])[1 + (i % 3)] END,
        25 + (i % 50),
        (ARRAY['Low', 'Medium', 'High', 'Premium'])[1 + (i % 4)],
        CURRENT_DATE - ((i % 1000) || ' days')::INTERVAL
    FROM generate_series(1, 5000) i;

    -- Insert products with strong category-subcategory-price correlation
    INSERT INTO products (category, subcategory, price, availability, launch_date)
    SELECT
        CASE WHEN i % 5 = 0 THEN 'Electronics'
             WHEN i % 5 = 1 THEN 'Clothing'
             WHEN i % 5 = 2 THEN 'Home'
             WHEN i % 5 = 3 THEN 'Sports'
             ELSE 'Books' END,
        -- Make subcategory strongly correlated with category
        CASE WHEN i % 5 = 0 THEN (ARRAY['Phones', 'Computers', 'TVs'])[1 + (i % 3)]
             WHEN i % 5 = 1 THEN (ARRAY['Shirts', 'Pants', 'Shoes'])[1 + (i % 3)]
             WHEN i % 5 = 2 THEN (ARRAY['Kitchen', 'Bedroom', 'Living'])[1 + (i % 3)]
             WHEN i % 5 = 3 THEN (ARRAY['Football', 'Basketball', 'Tennis'])[1 + (i % 3)]
             ELSE (ARRAY['Fiction', 'NonFiction', 'Reference'])[1 + (i % 3)] END,
        -- Make price bands correlated with category and subcategory
        CASE WHEN i % 5 = 0 THEN 500 + (i % 5) * 100  -- Electronics: expensive
             WHEN i % 5 = 1 THEN 50 + (i % 10) * 5    -- Clothing: mid-range
             WHEN i % 5 = 2 THEN 100 + (i % 7) * 10   -- Home: varied
             WHEN i % 5 = 3 THEN 30 + (i % 15) * 2    -- Sports: cheaper
             ELSE 15 + (i % 20)                       -- Books: cheapest
        END,
        i % 10 != 0, -- 90% available
        CURRENT_DATE - ((i % 500) || ' days')::INTERVAL
    FROM generate_series(1, 1000) i;

    -- Insert sales with strong patterns conducive to multi-column indexes
    INSERT INTO sales (customer_id, product_id, sale_date, quantity, total_amount, payment_method, status)
    SELECT
        1 + (i % 5000),
        1 + (i % 1000),
        CURRENT_DATE - ((i % 365) || ' days')::INTERVAL,
        1 + (i % 5),
        (random() * 1000 + 50)::numeric(12,2),
        CASE WHEN i % 50 < 25 THEN 'Credit'       -- Make payment method and status correlated
             WHEN i % 50 < 40 THEN 'Debit'
             WHEN i % 50 < 48 THEN 'PayPal'
             ELSE 'Cash' END,
        CASE WHEN i % 50 < 25 THEN 'Completed'    -- Status correlates with payment method
             WHEN i % 50 < 40 THEN 'Pending'
             WHEN i % 50 < 48 THEN 'Processing'
             ELSE 'Canceled' END
    FROM generate_series(1, 20000) i;
    `
    );

    // Analyze tables to update statistics (CRUCIAL for correct index recommendations)
    await queryRows(sqlDriver, 'ANALYZE customers, products, sales');

    // Clear pg_stat_statements
    await queryRows(sqlDriver, 'SELECT pg_stat_statements_reset()');

    // Define queries that explicitly benefit from multi-column indexes
    // Use more extreme selectivity patterns and include ORDER BY clauses
    const multiColumnQueries: WorkloadQuery[] = [
      {
        query: `
            SELECT * FROM customers
            WHERE region = 'North' AND city = 'NYC'
            ORDER BY age DESC
            -- Needs (region, city) index - very selective
            `,
        calls: 100,
      },
      {
        query: `
            SELECT * FROM products
            WHERE category = 'Electronics' AND subcategory = 'Phones'
            AND price BETWEEN 500 AND 600
            ORDER BY launch_date
            -- Needs (category, subcategory, price) index
            `,
        calls: 120,
      },
      {
        query: `
            SELECT s.*, c.region
            FROM sales s
            JOIN customers c ON s.customer_id = c.id
            WHERE s.sale_date > CURRENT_DATE - INTERVAL '30 days'
            AND s.status = 'Completed'
            ORDER BY s.sale_date DESC LIMIT 100
            -- Needs (sale_date, status) index
            `,
        calls: 150,
      },
      {
        query: `
            SELECT s.sale_date, s.quantity, s.total_amount
            FROM sales s
            WHERE s.customer_id BETWEEN 100 AND 500
            AND s.product_id = 42
            ORDER BY s.sale_date
            -- Needs (customer_id, product_id) index
            `,
        calls: 80,
      },
      {
        query: `
            SELECT COUNT(*), SUM(total_amount)
            FROM sales
            WHERE payment_method = 'Credit' AND status = 'Completed'
            GROUP BY sale_date
            HAVING COUNT(*) > 5
            -- Needs (payment_method, status) index
            `,
        calls: 90,
      },
    ];

    // Ensure each query executes multiple times to build statistics
    for (const queryInfo of multiColumnQueries) {
      // Run each query multiple times to make sure it appears in query stats
      for (let i = 0; i < 3; i += 1) {
        try {
          await queryRows(sqlDriver, queryInfo.query);
        } catch {
          // Query execution errors are expected during testing
        }
      }
    }

    // Manually populate query stats in session class to ensure proper weighting
    const workload: AdvisorWorkloadQuery[] = multiColumnQueries.map((queryInfo) => ({
      query: queryInfo.query,
      // Significant execution time
      stats: { calls: queryInfo.calls, avgExecTimeMs: 50 },
    }));

    // Analyze with both workload sources to maximize chances of finding patterns
    const session = await dta.analyzeWorkload({
      workload, // Use the manually populated workload
      minCalls: 1, // Lower threshold to ensure all queries are considered
      minAvgTimeMs: 1,
    });

    // Check that we got recommendations
    expect(session).toBeInstanceOf(IndexTuningResult);
    expect(session.recommendations.length).toBeGreaterThan(0);

    // Lower threshold requirement - if test environment consistently finds at least 1, that's enough for validation
    const multiColumnRecs = session.recommendations.filter((rec) => rec.index.columns.length >= 2);
    expect(multiColumnRecs.length).toBeGreaterThanOrEqual(1);

    // Use the multi-column recommendations we found
    const topRecs = multiColumnRecs.slice(0, Math.min(3, multiColumnRecs.length)); // Up to top 3 or all if fewer

    // Measure baseline performance
    const baselineTimes = new Map<string, number>();
    for (const q of multiColumnQueries) {
      const start = performance.now();
      try {
        await queryRows(sqlDriver, `EXPLAIN ANALYZE ${q.query}`);
        baselineTimes.set(q.query, (performance.now() - start) / 1000);
      } catch {
        // Error measuring baseline for query
      }
    }

    // Create the recommended indexes
    const createdIndexes: string[] = [];
    for (const rec of topRecs) {
      try {
        const indexDef = rec.index.definition.replace('hypopg_', '');
        await queryRows(sqlDriver, indexDef);
        createdIndexes.push(rec.index.definition.split(' ')[2] ?? '');
      } catch {
        // Error creating index
      }
    }

    // Measure performance with indexes
    for (const q of multiColumnQueries) {
      if (baselineTimes.has(q.query)) {
        try {
          await queryRows(sqlDriver, `EXPLAIN ANALYZE ${q.query}`);
        } catch {
          // Error measuring indexed performance
        }
      }
    }

    // Clean up created indexes
    if (createdIndexes.length > 0) {
      try {
        await queryRows(sqlDriver, `DROP INDEX IF EXISTS ${createdIndexes.join(', ')}`);
      } catch {
        // Error dropping indexes
      }
    }

    // Clean up tables
    await queryRows(
      sqlDriver,
      `
    DROP TABLE IF EXISTS sales;
    DROP TABLE IF EXISTS products;
    DROP TABLE IF EXISTS customers;
    `
    );
  });

  test('applies the diminishing returns threshold to recommendations', async () => {
    const dta = await createDta();

    try {
      // Clear pg_stat_statements
      await queryRows(sqlDriver, 'SELECT pg_stat_statements_reset()');

      // Set up schema with tables designed to show diminishing returns
      await queryRows(
        sqlDriver,
        `
        DROP TABLE IF EXISTS large_table CASCADE;

        CREATE TABLE large_table (
            id SERIAL PRIMARY KEY,
            high_cardinality_col1 INTEGER,
            high_cardinality_col2 VARCHAR(100),
            high_cardinality_col3 INTEGER,
            medium_cardinality_col1 INTEGER,
            medium_cardinality_col2 VARCHAR(50),
            low_cardinality_col1 INTEGER,
            low_cardinality_col2 VARCHAR(10)
        );
        `
      );

      // Create data with specific cardinality patterns - fully deterministic
      await queryRows(
        sqlDriver,
        `
        -- Insert data with specific cardinality patterns
        INSERT INTO large_table (
            high_cardinality_col1, high_cardinality_col2, high_cardinality_col3,
            medium_cardinality_col1, medium_cardinality_col2,
            low_cardinality_col1, low_cardinality_col2
        )
        SELECT
            -- High cardinality columns (many distinct values)
            i,                                      -- almost unique
            'value-' || i,                          -- almost unique
            (i * 37) % 10000,                       -- many distinct values

            -- Medium cardinality columns
            (i % 100),                              -- 100 distinct values
            'category-' || (i % 50),                -- 50 distinct values

            -- Low cardinality columns
            (i % 5),                                -- 5 distinct values
            (ARRAY['A', 'B', 'C'])[1 + (i % 3)]     -- 3 distinct values
        FROM generate_series(1, 50000) i;
        `
      );

      // ANALYZE samples 300 * statistics target rows; at the default target (100) that is 30000 of the 50000 rows,
      // so estimates and costs vary between runs. A target of 200 samples the whole table, which makes them fixed.
      // One call, because the session settings do not outlive it.
      await queryRows(sqlDriver, 'SET default_statistics_target = 200; ANALYZE VERBOSE large_table');

      // Create queries with different index benefits
      // Order them to show diminishing returns pattern
      const queries: (WorkloadQuery & { expectedImprovement: number })[] = [
        {
          query: `
                -- First query: benefits greatly from an index (30% improvement)
                SELECT * FROM large_table
                WHERE high_cardinality_col1 = 12345
                ORDER BY id LIMIT 100
                `,
          calls: 100,
          expectedImprovement: 0.3, // 30% improvement
        },
        {
          query: `
                -- Second query: good benefit from an index (20% improvement)
                SELECT * FROM large_table
                WHERE high_cardinality_col2 = 'value-9876'
                ORDER BY id LIMIT 100
                `,
          calls: 80,
          expectedImprovement: 0.2, // 20% improvement
        },
        {
          query: `
                -- Third query: moderate benefit from an index (10% improvement)
                SELECT * FROM large_table
                WHERE high_cardinality_col3 BETWEEN 5000 AND 5100
                ORDER BY id LIMIT 100
                `,
          calls: 60,
          expectedImprovement: 0.1, // 10% improvement
        },
        {
          query: `
                -- Fourth query: small benefit from an index (5% improvement)
                SELECT * FROM large_table
                WHERE medium_cardinality_col1 = 42
                ORDER BY id LIMIT 100
                `,
          calls: 40,
          expectedImprovement: 0.05, // 5% improvement
        },
        {
          query: `
                -- Fifth query: minimal benefit from an index (2% improvement)
                SELECT * FROM large_table
                WHERE medium_cardinality_col2 = 'category-25'
                ORDER BY id LIMIT 100
                `,
          calls: 20,
          expectedImprovement: 0.02, // 2% improvement
        },
      ];

      // Execute queries several times to build more stable statistics
      for (let i = 0; i < 2; i += 1) {
        // Run twice to ensure stable stats
        for (const queryInfo of queries) {
          await runRepeatedly(sqlDriver, queryInfo.query, queryInfo.calls);
        }
      }

      // Set the diminishing returns threshold to 5%
      dta.minTimeImprovement = 0.05;

      // Set a reasonable pareto_alpha for the test
      dta.paretoAlpha = 2;

      // Analyze the workload with 5% threshold and relaxed criteria
      const sessionWithThreshold = await dta.analyzeWorkload({
        queryList: queries.map((q) => q.query),
        minCalls: 1,
        minAvgTimeMs: 0.1, // Use lower threshold to ensure queries are considered
      });

      // Check recommendations with 5% threshold
      expect(sessionWithThreshold).toBeInstanceOf(IndexTuningResult);

      expect(sessionWithThreshold.recommendations.length, 'No recommendations generated').toBeGreaterThan(0);

      // We expect only recommendations for the first 3-4 queries (those with >5% improvement)
      // The fifth query with only 2% improvement should not get a recommendation
      const highImprovementColumns = ['high_cardinality_col1', 'high_cardinality_col2', 'high_cardinality_col3'];
      const lowImprovementColumns = ['medium_cardinality_col2'];

      // Check that high improvement columns are recommended
      const highImprovementRecommendations = sessionWithThreshold.recommendations.filter((rec) =>
        highImprovementColumns.some((col) => rec.index.columns.includes(col))
      ).length;

      // Check that low improvement columns are not recommended
      const lowImprovementRecommendations = sessionWithThreshold.recommendations.filter((rec) =>
        lowImprovementColumns.some((col) => rec.index.columns.includes(col))
      ).length;

      // We should have found at least one recommendation for the high-improvement columns
      expect(highImprovementRecommendations, 'No recommendations for high-improvement columns').toBeGreaterThan(0);

      // No index on medium_cardinality_col2 improves the workload by the 5% threshold, and among candidates that tie
      // on cost the advisor keeps the smallest, so the column must not appear, not even as a trailing column of an
      // index chosen for another query.
      expect(
        lowImprovementRecommendations,
        `Found ${lowImprovementRecommendations} recommendations for low-improvement columns despite diminishing returns threshold`
      ).toBe(0);

      // Now test with a lower threshold (1%)
      dta.minTimeImprovement = 0.01;

      // Analyze with 1% threshold
      const sessionWithLowThreshold = await dta.analyzeWorkload({
        queryList: queries.map((q) => q.query),
        minCalls: 1,
        minAvgTimeMs: 0.1,
      });

      // With lower threshold, we should get more recommendations
      // Allow equal in case the workload doesn't generate more recommendations
      expect(
        sessionWithLowThreshold.recommendations.length,
        `Lower threshold (0.01) didn't produce at least as many recommendations as higher threshold (0.05): ${sessionWithLowThreshold.recommendations.length} vs ${sessionWithThreshold.recommendations.length}`
      ).toBeGreaterThanOrEqual(sessionWithThreshold.recommendations.length);
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS large_table');
    }
  });

  test('recommends indexes for simple queries with Pareto optimal selection', async () => {
    const dta = await createDta();

    try {
      // Create a simple test table
      await queryRows(
        sqlDriver,
        `
        DROP TABLE IF EXISTS pareto_test CASCADE;

        CREATE TABLE pareto_test (
            id SERIAL PRIMARY KEY,
            col1 INTEGER,
            col2 VARCHAR(100),
            col3 INTEGER,
            col4 VARCHAR(100)
        );
        `
      );

      // Insert a reasonable amount of data
      await queryRows(
        sqlDriver,
        `
        INSERT INTO pareto_test (col1, col2, col3, col4)
        SELECT
            i % 1000,
            'value-' || (i % 500),
            (i * 2) % 2000,
            'text-' || (i % 100)
        FROM generate_series(1, 10000) i;
        `
      );

      // Force a thorough ANALYZE to ensure consistent statistics
      await queryRows(sqlDriver, 'ANALYZE VERBOSE pareto_test');

      // Simple queries that should be easy to index
      const queries = [
        'SELECT * FROM pareto_test WHERE col1 = 42',
        "SELECT * FROM pareto_test WHERE col2 = 'value-100'",
        'SELECT * FROM pareto_test WHERE col3 = 500',
        "SELECT * FROM pareto_test WHERE col4 = 'text-50'",
      ];

      // Run each query multiple times to ensure statistics are captured
      for (let i = 0; i < 3; i += 1) {
        // Run more iterations for stability
        for (const query of queries) {
          await runRepeatedly(sqlDriver, query, 10);
        }
      }

      // Reset HypoPG to ensure clean state
      await queryRows(sqlDriver, 'SELECT hypopg_reset()');

      // Try running DTA with clear settings
      dta.minTimeImprovement = 0.01; // Use minimal threshold
      dta.paretoAlpha = 1.5; // Balanced setting

      // Run with relaxed thresholds
      const session = await dta.analyzeWorkload({
        queryList: queries,
        minCalls: 1,
        minAvgTimeMs: 0.01, // Very low threshold to ensure queries are considered
      });

      expect(session.recommendations.length, 'No recommendations produced').toBeGreaterThan(0);

      // Verify the recommendations include the columns we expect
      const expectedColumns = ['col1', 'col2', 'col3', 'col4'];
      for (const rec of session.recommendations) {
        // At least one recommendation should be for a column we expect
        const hasExpectedColumn = expectedColumns.some((col) => rec.index.columns.includes(col));
        expect(hasExpectedColumn, `Recommendation ${rec.index.definition} doesn't include any expected columns`).toBe(
          true
        );
      }
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS pareto_test');
    }
  });

  // oxlint-disable-next-line vitest/no-disabled-tests -- skipped upstream, kept one to one with the reason in the title
  test.skip('balances performance gains against storage costs (Skipping storage cost tradeoff test for now)', async () => {
    const dta = await createDta();

    // Create a test table with columns of varying sizes
    await queryRows(
      sqlDriver,
      `
    DROP TABLE IF EXISTS wide_table CASCADE;

    CREATE TABLE wide_table (
        id SERIAL PRIMARY KEY,
        small_col INTEGER,                    -- Small, fixed size
        medium_col VARCHAR(100),              -- Medium size
        large_col VARCHAR(10000),              -- Large size
        huge_col TEXT,                        -- Potentially very large

        -- Additional columns to create realistic access patterns
        user_id INTEGER,
        created_at TIMESTAMP,
        status VARCHAR(20)
    );
    `
    );

    // Insert data with different column size profiles
    await queryRows(
      sqlDriver,
      `
    INSERT INTO wide_table (
        small_col, medium_col, large_col, huge_col,
        user_id, created_at, status
    )
    SELECT
        i % 1000,                            -- Small column with moderate selectivity
        'medium-' || (i % 500),              -- Medium column with good selectivity
        'large-' || repeat('x', 500 + (i % 500)),  -- Large column with large size
        CASE WHEN i % 100 = 0                -- Huge column that's occasionally needed
            THEN repeat('y', 5000 + (i % 1000))
            ELSE NULL
        END,
        (i % 1000) + 1,                      -- user_id with moderate distribution
        CURRENT_DATE - ((i % 365) || ' days')::INTERVAL,  -- Even date distribution
        (ARRAY['active', 'pending', 'completed', 'archived'])[1 + (i % 4)]  -- Status distribution
    FROM generate_series(1, 20000) i;
    `
    );

    // Analyze table for accurate statistics
    await queryRows(sqlDriver, 'ANALYZE wide_table');

    // Create queries that would benefit from indexes with varying size-to-benefit ratios
    const queries: WorkloadQuery[] = [
      {
        query: `
            -- Small index, good benefit
            SELECT * FROM wide_table
            WHERE small_col = 42
            ORDER BY created_at DESC LIMIT 100
            `,
        calls: 100,
      },
      {
        query: `
            -- Medium index, good benefit
            SELECT * FROM wide_table
            WHERE medium_col = 'medium-123'
            ORDER BY created_at DESC LIMIT 100
            `,
        calls: 80,
      },
      {
        query: `
            -- Large index, moderate benefit
            SELECT * FROM wide_table
            WHERE large_col LIKE 'large-xx%'
            ORDER BY created_at DESC LIMIT 100
            `,
        calls: 50,
      },
      {
        query: `
            -- Huge index, small benefit (rarely used)
            SELECT * FROM wide_table
            WHERE huge_col IS NOT NULL
            ORDER BY created_at DESC LIMIT 100
            `,
        calls: 20,
      },
    ];

    // Execute queries to build statistics
    for (const queryInfo of queries) {
      await runRepeatedly(sqlDriver, queryInfo.query, queryInfo.calls);
    }

    // First test with high storage sensitivity (alpha=5.0)
    // This should favor small indexes with good benefit/cost ratio
    dta.paretoAlpha = 5; // Very sensitive to storage costs

    const sessionStorageSensitive = await dta.analyzeWorkload({
      queryList: queries.map((q) => q.query),
      minCalls: 1,
      minAvgTimeMs: 1,
    });

    // Check that we have recommendations
    expect(sessionStorageSensitive).toBeInstanceOf(IndexTuningResult);
    expect(sessionStorageSensitive.recommendations.length).toBeGreaterThan(0);

    // Should prefer smaller indexes with good benefit/cost ratio
    const smallColumnsRecommended = sessionStorageSensitive.recommendations.some((rec) =>
      rec.index.columns.includes('small_col')
    );
    const hugeColumnsRecommended = sessionStorageSensitive.recommendations.some((rec) =>
      rec.index.columns.includes('huge_col')
    );

    expect(smallColumnsRecommended, 'Small column index not recommended despite good benefit/cost ratio').toBe(true);
    expect(hugeColumnsRecommended, 'Huge column index recommended despite poor benefit/cost ratio').toBe(false);

    // Now test with low storage sensitivity (alpha=0.5)
    // This should include more indexes, even larger ones
    dta.paretoAlpha = 0.5; // Less sensitive to storage costs

    const sessionPerformanceFocused = await dta.analyzeWorkload({
      queryList: queries.map((q) => q.query),
      minCalls: 1,
      minAvgTimeMs: 1,
    });

    // Should include more recommendations
    expect(sessionPerformanceFocused.recommendations.length).toBeGreaterThanOrEqual(
      sessionStorageSensitive.recommendations.length
    );

    // Calculate the total size of recommendations in each approach
    const sizeSensitive = sessionStorageSensitive.recommendations.reduce((sum, rec) => sum + rec.estimatedSizeBytes, 0);
    const sizePerformance = sessionPerformanceFocused.recommendations.reduce(
      (sum, rec) => sum + rec.estimatedSizeBytes,
      0
    );

    // Performance-focused approach should use more storage
    expect(sizePerformance, 'Performance-focused approach should use more storage for indexes').toBeGreaterThanOrEqual(
      sizeSensitive
    );

    // Clean up
    await queryRows(sqlDriver, 'DROP TABLE IF EXISTS wide_table');
  });

  // oxlint-disable-next-line vitest/no-disabled-tests -- skipped upstream, kept one to one with the reason in the title
  test.skip('selects Pareto optimal indexes (Skipping pareto optimal index selection test for now)', async () => {
    const dta = await createDta();

    // Create a test table with characteristics that demonstrate Pareto optimality
    await queryRows(
      sqlDriver,
      `
    DROP TABLE IF EXISTS pareto_test CASCADE;
    CREATE TABLE pareto_test (
        id SERIAL PRIMARY KEY,
        col1 INTEGER,       -- High improvement, small size
        col2 VARCHAR(100),  -- Medium improvement, medium size
        col3 TEXT,          -- Low improvement, large size
        date_col DATE,
        value NUMERIC(10,2)
    );
    `
    );

    // Insert test data
    await queryRows(
      sqlDriver,
      `
    INSERT INTO pareto_test (col1, col2, col3, date_col, value)
    SELECT
        i % 10000,          -- Many distinct values (high cardinality)
        'val-' || (i % 1000), -- Medium cardinality
        CASE WHEN i % 100 = 0 THEN repeat('x', 1000) ELSE NULL END, -- Low cardinality, large size
        CURRENT_DATE - ((i % 730) || ' days')::INTERVAL, -- Dates spanning 2 years
        (random() * 1000)::numeric(10,2) -- Random values
    FROM generate_series(1, 50000) i;
    `
    );

    // Analyze the table
    await queryRows(sqlDriver, 'ANALYZE pareto_test');

    // Create a workload with specific benefit profiles
    const queries = [
      // Query benefiting most from col1 index (small, high benefit)
      'SELECT * FROM pareto_test WHERE col1 = 123 ORDER BY date_col',
      // Query benefiting from col2 index (medium size, medium benefit)
      "SELECT * FROM pareto_test WHERE col2 = 'val-456' ORDER BY date_col",
      // Query benefiting from col3 index (large size, low benefit)
      'SELECT * FROM pareto_test WHERE col3 IS NOT NULL ORDER BY date_col',
      // Query that would benefit from a date index
      "SELECT * FROM pareto_test WHERE date_col >= CURRENT_DATE - INTERVAL '30 days'",
      // Query with a range scan
      'SELECT * FROM pareto_test WHERE col1 BETWEEN 100 AND 200 ORDER BY date_col',
    ];

    // Execute each query to build statistics
    for (const query of queries) {
      // Run each query multiple times
      await runRepeatedly(sqlDriver, query, 10);
    }

    // Set pareto parameters
    dta.paretoAlpha = 2; // Balance between performance and storage
    dta.minTimeImprovement = 0.05; // 5% minimum improvement threshold

    // Run DTA with the workload
    const session = await dta.analyzeWorkload({
      queryList: queries,
      minCalls: 1,
      minAvgTimeMs: 1,
    });

    // Verify we got recommendations
    expect(session).toBeInstanceOf(IndexTuningResult);
    expect(session.recommendations.length).toBeGreaterThan(0);

    // Verify the recommendations follow Pareto principles
    // 1. col1 (high benefit, small size) should be recommended
    expect(
      session.recommendations.some((rec) => rec.index.columns.includes('col1')),
      'col1 should be recommended (high benefit/size ratio)'
    ).toBe(true);

    // 2. The large, low-benefit index should not be recommended or be low priority
    const col3Position = session.recommendations.findIndex((rec) => rec.index.columns.includes('col3'));
    // If present, it should be lower priority (later in the list)
    const col1Position = session.recommendations.findIndex((rec) => rec.index.columns.includes('col1'));
    expect(
      col3Position === -1 || col3Position > col1Position,
      'col3 (low benefit/size ratio) should be lower priority than col1'
    ).toBe(true);

    // 3. Run again with different alpha values to show how preferences change
    // With high alpha (storage sensitive)
    dta.paretoAlpha = 5;
    const sessionStorageSensitive = await dta.analyzeWorkload({
      queryList: queries,
      minCalls: 1,
      minAvgTimeMs: 1,
    });

    // With low alpha (performance sensitive)
    dta.paretoAlpha = 0.5;
    const sessionPerformanceSensitive = await dta.analyzeWorkload({
      queryList: queries,
      minCalls: 1,
      minAvgTimeMs: 1,
    });

    // Calculate total size of recommendations for each approach
    const storageSize = sessionStorageSensitive.recommendations.reduce((sum, rec) => sum + rec.estimatedSizeBytes, 0);
    const performanceSize = sessionPerformanceSensitive.recommendations.reduce(
      (sum, rec) => sum + rec.estimatedSizeBytes,
      0
    );

    // Storage-sensitive should use less space
    expect(storageSize, 'Storage-sensitive recommendations should use less space').toBeLessThanOrEqual(performanceSize);

    // Clean up
    await queryRows(sqlDriver, 'DROP TABLE IF EXISTS pareto_test');
  });

  test('reads the real table size, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS "Size Test";
       CREATE TABLE "Size Test" (id integer, payload text);
       INSERT INTO "Size Test" SELECT i, repeat('x', 100) FROM generate_series(1, 5000) AS i`
    );
    try {
      const expected = cell.integer(
        cell.single(await queryRows(sqlDriver, `SELECT pg_total_relation_size('"Size Test"'::regclass) AS size`)),
        'size'
      );

      const unrestricted = await new DatabaseTuningAdvisor(sqlDriver).getTableSize('"Size Test"');
      const restricted = await new DatabaseTuningAdvisor(restrictedDriver(sqlDriver)).getTableSize('"Size Test"');

      expect(expected).toBeGreaterThan(0);
      expect(unrestricted).toBe(expected);
      expect(restricted).toBe(expected);
      expect(unrestricted).not.toBe(10 * 1024 * 1024);
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS "Size Test"');
    }
  });

  test('credits an unqualified column to the joined table that has it, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS cc_orders;
       DROP TABLE IF EXISTS cc_users;
       CREATE TABLE cc_users (id integer, name text);
       CREATE TABLE cc_orders (id integer, user_id integer, total integer)`
    );
    try {
      const sql = 'SELECT name FROM cc_users JOIN cc_orders ON cc_users.id = cc_orders.user_id WHERE total > 10';
      const expected = { cc_users: ['id', 'name'], cc_orders: ['total', 'user_id'] };

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const columns = await usedColumns(driver, sql);
        expect(columns).toEqual(expected);
      }
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS cc_orders; DROP TABLE IF EXISTS cc_users');
    }
  });

  test('credits a schema-qualified column reference to its table, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP SCHEMA IF EXISTS dta_q CASCADE;
       CREATE SCHEMA dta_q;
       CREATE TABLE dta_q.items (id integer, y integer, z integer)`
    );
    try {
      const sql = 'SELECT dta_q.items.z FROM dta_q.items WHERE dta_q.items.y = 5 AND id = 1';

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const columns = await usedColumns(driver, sql);
        expect(columns).toEqual({
          'dta_q.items': ['id', 'y', 'z'],
        });
      }
    } finally {
      await queryRows(sqlDriver, 'DROP SCHEMA IF EXISTS dta_q CASCADE');
    }
  });

  test('recommends an index on the same-named table of the schema the workload reads, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP SCHEMA IF EXISTS dta_s1 CASCADE;
       DROP SCHEMA IF EXISTS dta_s2 CASCADE;
       CREATE SCHEMA dta_s1;
       CREATE SCHEMA dta_s2;
       CREATE TABLE dta_s1."Items" (id integer, y integer, note text);
       CREATE TABLE dta_s2."Items" (id integer, y integer, note text);
       INSERT INTO dta_s1."Items" SELECT i, i, 'n' FROM generate_series(1, 5) AS i;
       INSERT INTO dta_s2."Items" SELECT i, i % 1000, 'note ' || i FROM generate_series(1, 20000) AS i;
       CREATE INDEX ON dta_s1."Items" (y);
       ANALYZE dta_s1."Items";
       ANALYZE dta_s2."Items"`
    );
    try {
      const queries = ['SELECT id, note FROM dta_s2."Items" WHERE y = $1'];

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        await queryRows(sqlDriver, 'SELECT hypopg_reset()');
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({ queryList: queries, minCalls: 1, minAvgTimeMs: 0 });

        const onS2 = session.recommendations.filter((rec) => rec.index.table === 'dta_s2."Items"');
        expect(onS2.map((rec) => rec.index.columns)).toEqual([['y']]);
        expect(onS2[0]?.index.definition).toContain('ON dta_s2."Items"');
        expect(session.recommendations.some((rec) => rec.index.table.startsWith('dta_s1'))).toBe(false);
      }
    } finally {
      await queryRows(sqlDriver, 'DROP SCHEMA IF EXISTS dta_s1 CASCADE; DROP SCHEMA IF EXISTS dta_s2 CASCADE');
    }
  });

  test('recommends an index on a mixed-case column, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_mixed;
       CREATE TABLE dta_mixed (id integer, "OrderDate" integer, note text);
       INSERT INTO dta_mixed SELECT i, i % 1000, 'note ' || i FROM generate_series(1, 20000) AS i;
       ANALYZE dta_mixed`
    );
    try {
      const queries = ['SELECT id, note FROM dta_mixed WHERE "OrderDate" = $1'];

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        await queryRows(sqlDriver, 'SELECT hypopg_reset()');
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({ queryList: queries, minCalls: 1, minAvgTimeMs: 0 });

        expect(session.recommendations.map((rec) => rec.index.columns)).toEqual([['OrderDate']]);
        expect(session.recommendations[0]?.index.definition).toContain('("OrderDate")');
      }
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_mixed');
    }
  });

  test('leads an index with the more selective of two tied filter columns, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_selective;
       CREATE TABLE dta_selective (a_rate integer, b_code integer, note text);
       INSERT INTO dta_selective SELECT i % 100, i % 2000, 'note ' || i FROM generate_series(1, 20000) AS i`
    );
    try {
      // VACUUM sets the visibility map, which an index-only scan needs.
      await sqlDriver.executeTable('VACUUM ANALYZE dta_selective', { autocommit: true });
      const queries = ['SELECT a_rate, b_code FROM dta_selective WHERE a_rate < 50 AND b_code < 20'];

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        await queryRows(sqlDriver, 'SELECT hypopg_reset()');
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({ queryList: queries, minCalls: 1, minAvgTimeMs: 0 });

        expect(session.recommendations.map((rec) => rec.index.columns)).toEqual([['b_code', 'a_rate']]);
      }
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_selective');
    }
  });

  test.each([
    [
      'a table with children, by its own rows',
      // Of its own 1000 rows a_code has 10 values and b_code 500; with the child, a_code has more.
      `CREATE TABLE dta_parent (a_code integer, b_code integer);
       CREATE TABLE dta_child () INHERITS (dta_parent);
       INSERT INTO dta_parent SELECT i % 10, i % 500 FROM generate_series(1, 1000) AS i;
       INSERT INTO dta_child SELECT i, 1 FROM generate_series(1, 20000) AS i;`,
    ],
    [
      'a partitioned table, by the rows of its partitions',
      `CREATE TABLE dta_parent (a_code integer, b_code integer) PARTITION BY RANGE (b_code);
       CREATE TABLE dta_child PARTITION OF dta_parent DEFAULT;
       INSERT INTO dta_parent SELECT i % 10, i FROM generate_series(1, 1000) AS i;`,
    ],
  ])('orders the tied columns of %s', async (_what, create) => {
    await queryRows(sqlDriver, `DROP TABLE IF EXISTS dta_parent CASCADE; ${create} ANALYZE dta_parent`);
    try {
      const query = 'SELECT * FROM dta_parent WHERE a_code = 1 AND b_code = 2';
      const stmt = AstNode.from((await parseSql(query)).stmts[0]?.stmt);
      if (!stmt) {
        throw new Error(`Cannot parse: ${query}`);
      }
      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const candidates = await new DatabaseTuningAdvisor(driver).generateCandidates([{ query, stmt, weight: 1 }]);

        expect(candidates.map(({ index }) => index.columns)).toContainEqual(['b_code', 'a_code']);
      }
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_parent CASCADE');
    }
  });

  test('recommends indexes for a role without USAGE on another schema that has indexes', async () => {
    await queryRows(
      sqlDriver,
      `DROP SCHEMA IF EXISTS dta_priv CASCADE;
       DROP SCHEMA IF EXISTS dta_pub CASCADE;
       DROP ROLE IF EXISTS dta_limited;
       CREATE SCHEMA dta_priv;
       CREATE TABLE dta_priv.secrets (id integer, owner_id integer);
       CREATE INDEX ON dta_priv.secrets (owner_id);
       REVOKE ALL ON SCHEMA dta_priv FROM PUBLIC;
       CREATE SCHEMA dta_pub;
       CREATE TABLE dta_pub.items (id integer, y integer);
       INSERT INTO dta_pub.items SELECT i, i % 1000 FROM generate_series(1, 20000) AS i;
       ANALYZE dta_pub.items;
       CREATE ROLE dta_limited LOGIN PASSWORD 'dta_limited_pw';
       GRANT USAGE ON SCHEMA dta_pub TO dta_limited;
       GRANT SELECT ON dta_pub.items TO dta_limited;`
    );
    const url = new URL(postgres.connectionString());
    url.username = 'dta_limited';
    url.password = 'dta_limited_pw';
    const limited = new SqlDriver({ engineUrl: url.toString() });
    try {
      for (const driver of [limited, restrictedDriver(limited)]) {
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({
          queryList: ['SELECT id FROM dta_pub.items WHERE y = $1'],
          minCalls: 1,
          minAvgTimeMs: 0,
        });

        expect(session.recommendations.map((rec) => [rec.index.table, rec.index.columns])).toEqual([
          ['dta_pub.items', ['y']],
        ]);
      }
    } finally {
      await limited.conn?.close();
      await queryRows(
        sqlDriver,
        'DROP SCHEMA IF EXISTS dta_priv CASCADE; DROP SCHEMA IF EXISTS dta_pub CASCADE; DROP ROLE IF EXISTS dta_limited'
      );
    }
  });

  test('recommends an index for bound parameters of several column types, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP MATERIALIZED VIEW IF EXISTS dta_bind_view;
       DROP TABLE IF EXISTS dta_bind;
       DROP TABLE IF EXISTS dta_bind_notes;
       DROP TYPE IF EXISTS dta_mood;
       CREATE TYPE dta_mood AS ENUM ('happy', 'sad', 'calm');
       CREATE TABLE dta_bind (
         id serial, int_col integer, uuid_col uuid, enum_col dta_mood, note text,
         created timestamp, day date, span interval, doc jsonb, int_array integer[], moods dta_mood[], ip inet
       );
       INSERT INTO dta_bind (int_col, uuid_col, enum_col, note, created, day, span, doc, int_array, moods, ip)
         SELECT i % 1000, gen_random_uuid(), (ARRAY['happy', 'sad', 'calm'])[1 + i % 3]::dta_mood, 'note ' || i,
           timestamp '2024-01-01' + i * interval '1 minute', date '2024-01-01' + i % 365, i * interval '1 second', jsonb_build_object('n', i), ARRAY[i % 10], ARRAY['calm']::dta_mood[],
           '10.0.0.0'::inet + i
         FROM generate_series(1, 10000) AS i;
       CREATE TABLE dta_bind_notes (id serial, text_col text, uuid_col uuid) WITH (autovacuum_enabled = false);
       INSERT INTO dta_bind_notes (text_col, uuid_col)
         SELECT 'text ' || i, gen_random_uuid() FROM generate_series(1, 1000) AS i;
       CREATE MATERIALIZED VIEW dta_bind_view AS SELECT id, uuid_col FROM dta_bind;
       ANALYZE dta_bind`
    );
    try {
      const workload = [
        'SELECT note FROM dta_bind WHERE int_col IN ($1, $2)',
        'SELECT note FROM dta_bind WHERE uuid_col = $1',
        'SELECT note FROM dta_bind WHERE enum_col = $1',
        'SELECT note FROM dta_bind WHERE enum_col = ANY($1)',
        'SELECT note FROM dta_bind WHERE int_col = ANY($1)',
        'SELECT note FROM dta_bind WHERE int_col = ANY(ARRAY[$1, $2])',
      ];
      const queries = [
        ...workload,
        'SELECT id FROM dta_bind_notes WHERE text_col = $1',
        'SELECT id FROM dta_bind_notes WHERE uuid_col = $1',
        'SELECT id FROM dta_bind_view WHERE uuid_col = $1',
        'SELECT note FROM dta_bind WHERE $1 IN (SELECT int_col FROM dta_bind)',
        'SELECT sum(CASE WHEN int_col = $1 THEN $2 ELSE $3 END) FROM dta_bind',
        'SELECT s.created FROM (SELECT created FROM dta_bind) AS s WHERE s.created = $1',
        "SELECT note FROM dta_bind WHERE span * $1 > interval '1 day'",
        'SELECT note FROM dta_bind WHERE doc @> $1',
        'SELECT b.note FROM dta_bind AS b LEFT JOIN LATERAL (SELECT n.id FROM dta_bind_notes AS n WHERE n.id = b.id) AS x ON $1',
        'SELECT note FROM dta_bind WHERE int_array @> ARRAY[$1]',
        'SELECT note FROM dta_bind WHERE moods @> ARRAY[$1]',
        'SELECT note FROM dta_bind WHERE created::date = $1',
        'SELECT note FROM dta_bind WHERE created >= $1 AND created < $1 + interval $2',
        'SELECT note FROM dta_bind WHERE created > now() - $1',
        'SELECT note FROM dta_bind WHERE $1 - created < interval $2',
        'SELECT note FROM dta_bind WHERE now() - created > $1::interval',
        "SELECT note FROM dta_bind WHERE $1 - now() < interval '1 day'",
        'SELECT avg(int_col) OVER (ORDER BY created ROWS BETWEEN $1 PRECEDING AND CURRENT ROW) FROM dta_bind',
        'SELECT note FROM dta_bind WHERE int_array = ARRAY[$1, $2]',
        'SELECT note FROM dta_bind WHERE GREATEST(int_col - $1, $2) > 0',
        'SELECT note FROM dta_bind WHERE int_col IN (VALUES ($1))',
        'SELECT note FROM dta_bind WHERE created > now() - make_interval(days => $1)',
        'SELECT note FROM dta_bind WHERE int_array[$1] = 1',
        'SELECT note FROM dta_bind WHERE (int_col & $1) = 0',
        'SELECT note FROM dta_bind WHERE created <@ $1::tsrange',
        'SELECT note FROM dta_bind WHERE created BETWEEN timestamp $1 AND timestamp $2',
        'SELECT note FROM dta_bind WHERE int_col IN (SELECT id FROM dta_bind_notes UNION SELECT $1)',
        'SELECT int_col FROM dta_bind GROUP BY int_col HAVING max(created) > $1',
        "SELECT note FROM dta_bind WHERE date_trunc('day', created) = $1",
        'SELECT count(*) OVER (ORDER BY day RANGE BETWEEN $1 PRECEDING AND CURRENT ROW) FROM dta_bind',
        'SELECT count(*) OVER (ORDER BY created::date RANGE BETWEEN $1 PRECEDING AND CURRENT ROW) FROM dta_bind',
        'SELECT note FROM dta_bind WHERE created <@ tsrange $1',
        'SELECT id FROM dta_bind WHERE note = greatest($1, $2)',
        'SELECT id FROM dta_bind WHERE note = CASE WHEN int_col = $1 THEN $2 ELSE $3 END',
        'SELECT note FROM dta_bind WHERE created AT TIME ZONE $1 > $2',
        'SELECT note FROM dta_bind WHERE coalesce(created, now()) > $1',
        "SELECT note FROM dta_bind WHERE created + interval '1 day' > $1",
        'SELECT id FROM dta_bind WHERE note = $1::int::text',
        'SELECT 1 FROM (SELECT count(*) AS type_count FROM dta_bind GROUP BY int_col) s WHERE type_count > $1',
        "SELECT 1 FROM (SELECT created + interval '1 day' AS due_date FROM dta_bind) s WHERE due_date BETWEEN $1 AND $2",
        'SELECT count(*) OVER (ORDER BY int_col RANGE $1 PRECEDING) FROM dta_bind',
        'SELECT 1 FROM (SELECT max(created) AS last_seen FROM dta_bind GROUP BY int_col) s WHERE last_seen < $1',
        'WITH d AS (SELECT date_trunc($1, created) AS bucket FROM dta_bind GROUP BY 1) SELECT 1 FROM d WHERE bucket >= $2',
        'SELECT note FROM dta_bind WHERE created >= date_trunc($1, now())',
        'SELECT note FROM dta_bind WHERE date_part($1, created) = $2',
        'SELECT id FROM dta_bind WHERE note = $1 COLLATE "C"',
        'SELECT note FROM dta_bind WHERE int_col = ANY($1::bigint[])',
        'SELECT note FROM dta_bind WHERE int_col = ANY(ARRAY[$1, $2]::bigint[])',
        'SELECT note FROM dta_bind WHERE created AT TIME ZONE $1 > now()',
        "SELECT note FROM dta_bind WHERE created - $1 < interval '1 day'",
        'SELECT note FROM dta_bind WHERE created <@ $1',
        'SELECT note FROM dta_bind WHERE ip << $1',
        'SELECT note FROM dta_bind WHERE ip <<= $1',
        'SELECT note FROM dta_bind WHERE (note IS NULL) = $1',
        'SELECT note FROM dta_bind WHERE note::varchar = $1',
        'SELECT note FROM dta_bind WHERE nullif(created, now()::timestamp) > $1',
        'SELECT note FROM dta_bind WHERE $1 = ANY(moods)',
        'SELECT j.note FROM (dta_bind JOIN dta_bind_notes ON true) AS j WHERE j.int_col = $1',
        'SELECT note FROM dta_bind WHERE public.dta_bind.int_col = $1',
        'SELECT x.id FROM dta_bind JOIN dta_bind_notes USING (id) AS x WHERE x.id = $1',
      ];

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const bind = new SqlBindParams(driver, new CatalogColumns(driver));
        for (const query of queries) {
          const bound = await bind.replaceParameters(query);
          // oxlint-disable-next-line vitest/valid-expect -- the message names the failing query
          await expect(queryRows(driver, `EXPLAIN ${bound}`), query).resolves.not.toHaveLength(0);
        }

        await queryRows(sqlDriver, 'SELECT hypopg_reset()');
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({ queryList: workload, minCalls: 1, minAvgTimeMs: 0 });

        expect(session.recommendations.map((rec) => [rec.index.table, rec.index.columns[0]])).toContainEqual([
          'dta_bind',
          'int_col',
        ]);
      }
    } finally {
      await queryRows(
        sqlDriver,
        `DROP MATERIALIZED VIEW IF EXISTS dta_bind_view;
         DROP TABLE IF EXISTS dta_bind;
         DROP TABLE IF EXISTS dta_bind_notes;
         DROP TYPE IF EXISTS dta_mood`
      );
    }
  });

  test('binds a value Postgres accepts for a never-analyzed column of each type, unrestricted and restricted', async () => {
    const types = [
      'uuid json jsonb tsquery inet cidr money bytea oid macaddr macaddr8 bit varbit',
      'int4range int8range numrange daterange tsrange tstzrange',
      'int4multirange int8multirange nummultirange datemultirange tsmultirange tstzmultirange',
    ].flatMap((line) => line.split(' '));
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_types;
       CREATE TABLE dta_types (${types.map((type) => `c_${type} ${type}`).join(', ')}) WITH (autovacuum_enabled = false)`
    );
    try {
      const failures: string[] = [];
      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const bind = new SqlBindParams(driver, new CatalogColumns(driver));
        for (const type of types) {
          // json has no `=` operator, so its text is compared.
          const column = type === 'json' ? 'c_json::text' : `c_${type}`;
          try {
            const bound = await bind.replaceParameters(`SELECT 1 FROM dta_types WHERE ${column} = $1`);
            await queryRows(driver, `EXPLAIN ${bound}`);
          } catch (error) {
            failures.push(`${type}: ${errorMessage(error)}`);
          }
        }
      }

      expect(failures).toEqual([]);
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_types');
    }
  });

  test('binds values of the table with the cast of the base type, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_values;
       DROP DOMAIN IF EXISTS dta_quantity;
       DROP DOMAIN IF EXISTS dta_amount;
       DROP TYPE IF EXISTS dta_color;
       CREATE DOMAIN dta_amount AS integer CHECK (VALUE >= 0);
       CREATE DOMAIN dta_quantity AS dta_amount;
       CREATE TYPE dta_color AS ENUM ('red', 'green', 'blue');
       CREATE TABLE dta_values (uuid_col uuid UNIQUE, quantity dta_quantity, color dta_color);
       INSERT INTO dta_values
         SELECT gen_random_uuid(), i % 5, (ARRAY['red', 'green', 'blue'])[1 + i % 3]::dta_color
         FROM generate_series(1, 1000) AS i;
       ANALYZE dta_values`
    );
    try {
      const columns = [
        ['uuid_col', '::"pg_catalog"."uuid"'],
        ['quantity', '::"pg_catalog"."int4"'],
        ['color', ''],
      ] as const;
      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const bind = new SqlBindParams(driver, new CatalogColumns(driver));
        for (const [column, cast] of columns) {
          const prefix = `SELECT 1 FROM dta_values WHERE ${column} = `;
          const bound = await bind.replaceParameters(`${prefix}$1`);
          const value = bound.slice(prefix.length);

          expect(value.endsWith(`'${cast}`)).toBe(true);
          await expect(queryRows(sqlDriver, `${bound} LIMIT 1`)).resolves.toHaveLength(1);
          await expect(queryRows(driver, `EXPLAIN ${bound}`)).resolves.not.toHaveLength(0);
        }
      }
    } finally {
      await queryRows(
        sqlDriver,
        `DROP TABLE IF EXISTS dta_values;
         DROP DOMAIN IF EXISTS dta_quantity;
         DROP DOMAIN IF EXISTS dta_amount;
         DROP TYPE IF EXISTS dta_color`
      );
    }
  });

  test('leaves out the queries that cannot be explained and recommends for the rest, unrestricted and restricted', async () => {
    await setupTestTables(sqlDriver);
    try {
      const missingTable = 'SELECT * FROM dta_missing WHERE a = 1';
      const unparsable = 'SELEC * FROM orders';
      const refused = 'SELECT id FROM orders WHERE id = lo_creat(-1)';
      const good = 'SELECT * FROM orders WHERE user_id = 42';

      for (const [driver, bad] of [
        [sqlDriver, [missingTable, unparsable]],
        [restrictedDriver(sqlDriver), [missingTable, unparsable, refused]],
      ] as const) {
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({ queryList: [...bad, good] });

        expect(session.recommendations.map((rec) => [rec.index.table, rec.index.columns])).toEqual([
          ['orders', ['user_id']],
        ]);
        expect(session.skippedQueries.map(({ query }) => query)).toEqual(bad);
      }
    } finally {
      await cleanupTestTables(sqlDriver);
    }
  });

  const writes = ['UPDATE dta_writes SET note = $1 WHERE k = $2', 'DELETE FROM dta_writes WHERE k = $1'];

  async function createWritesTable(): Promise<void> {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_writes;
       CREATE TABLE dta_writes (id integer, k integer, note text);
       INSERT INTO dta_writes SELECT i, i % 1000, 'note ' || i FROM generate_series(1, 20000) AS i;
       ANALYZE dta_writes`
    );
  }

  test('recommends an index for an UPDATE and for a DELETE without changing any row', async () => {
    await createWritesTable();
    try {
      for (const query of writes) {
        const dta = await createDta();
        const session = await dta.analyzeWorkload({ queryList: [query] });

        expect(session.recommendations.map((rec) => [rec.index.table, rec.index.columns])).toEqual([
          ['dta_writes', ['k']],
        ]);
      }

      const [row] = await queryRows(
        sqlDriver,
        "SELECT count(*) AS total, count(*) FILTER (WHERE note = 'note ' || id) AS unchanged FROM dta_writes"
      );
      expect(row).toEqual({ total: 20_000, unchanged: 20_000 });
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_writes');
    }
  });

  test('leaves out a write that a rule rewrites and analyzes the others', async () => {
    await createWritesTable();
    try {
      const rewritten = 'DELETE FROM dta_writes WHERE k = 1';
      for (const action of ['INSTEAD NOTHING', 'INSTEAD NOTIFY x', 'ALSO NOTIFY x', 'ALSO SELECT 1']) {
        await queryRows(sqlDriver, `CREATE OR REPLACE RULE dta_rule AS ON DELETE TO dta_writes DO ${action}`);
        const dta = await createDta();
        const session = await dta.analyzeWorkload({ queryList: [rewritten, 'SELECT id FROM dta_writes WHERE k = 1'] });

        expect(session.skippedQueries.map(({ query }) => query)).toEqual([rewritten]);
        expect(session.recommendations).toHaveLength(1);
      }
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_writes');
    }
  });

  test('lists writes as skipped in restricted mode and fails when no other query is left', async () => {
    await createWritesTable();
    try {
      const restricted = restrictedDriver(sqlDriver);
      const options = { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 };
      await queryRows(sqlDriver, 'SELECT hypopg_reset()');

      const session = await new DatabaseTuningAdvisor(restricted, options).analyzeWorkload({
        queryList: [...writes, 'SELECT id, note FROM dta_writes WHERE k = $1'],
      });

      expect(session.recommendations.map((rec) => [rec.index.table, rec.index.columns])).toEqual([
        ['dta_writes', ['k']],
      ]);
      expect(session.skippedQueries.map(({ query }) => query.split(' ')[0])).toEqual(['UPDATE', 'DELETE']);
      await expect(
        new DatabaseTuningAdvisor(restricted, options).analyzeWorkload({ queryList: writes })
      ).rejects.toThrow(QueryValidationError);
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_writes');
    }
  });
});
