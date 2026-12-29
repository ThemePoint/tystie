import type { ServerPlatform } from './types';

export const sqlserver = {
	id: 'sqlserver',
	dialect: 'sqlserver',
	label: 'SQL Server',
	// No simple-icons entry (removed at Microsoft's request): generic database icon in SQL Server red.
	icon: { hex: '#CC2927' },
	kind: 'server',
	defaultPort: 1433,
	authMethods: ['password', 'none'],
	// RDS for SQL Server and Cloud SQL for SQL Server have no IAM database login.
	cloudProviders: ['azure'],
	// JDBC style: sqlserver://host:1433;databaseName=db;user=sa
	url: { schemes: ['sqlserver', 'mssql'], style: 'semicolon' },
} as const satisfies ServerPlatform;
