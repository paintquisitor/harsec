export {};

declare global {
  // rc.6 omits these type declarations from its generated abstract database
  // constructors. The node:sqlite driver supplies its own typed query builders.
  type MySqlDatabaseBuilders = object;
  type PgDatabaseBuilders = object;
  type SQLiteDatabaseBuilders = object;
}
