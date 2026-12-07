-- The Vitest integration suite runs against a separate database so a test run
-- can never touch development data.
CREATE DATABASE ledgerline_test OWNER postgres;
