export type McpTransportType = "stdio" | "streamable-http" | "sse";

export type BuiltInMcpTemplateId = "playwright-mcp" | "chrome-devtools-mcp";

export interface McpOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  authUrl?: string;
  redirectUri?: string;
  scopes?: string[];
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

export interface McpServerAuthConfig {
  type: "none" | "bearer" | "oauth";
  token?: string;
  tokenEnv?: string;
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  authUrl?: string;
  redirectUri?: string;
  scopes?: string[];
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  oauth?: McpOAuthConfig;
}

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  transport: McpTransportType;
  enabled: boolean;
  isBuiltInTemplate?: boolean;
  templateId?: BuiltInMcpTemplateId;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  headerNames?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  auth?: McpServerAuthConfig;
  createdAt?: number;
  updatedAt?: number;
}

export interface McpServerSecretRecord {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  bearerToken?: string;
  oauthClientSecret?: string;
  oauthAccessToken?: string;
  oauthRefreshToken?: string;
  oauthExpiresAt?: number;
}

export interface McpServerSummary {
  id: string;
  name: string;
  description: string;
  transport: McpTransportType;
  enabled: boolean;
  isBuiltInTemplate: boolean;
  templateId?: BuiltInMcpTemplateId;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  headerNames: string[];
  hasCustomHeaders: boolean;
  authType: "none" | "bearer" | "oauth";
  oauthClientId?: string;
  oauthTokenUrl?: string;
  oauthAuthUrl?: string;
  oauthRedirectUri?: string;
  oauthScopes?: string[];
  tokenEnv?: string;
  envKeys: string[];
  hasSecretEnv: boolean;
  hasAuthToken: boolean;
  hasRefreshToken?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertMcpServerInput {
  id?: string;
  name: string;
  description?: string;
  transport: McpTransportType;
  enabled?: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  auth?: McpServerAuthConfig;
}

export interface McpOAuthExchangeInput {
  serverId: string;
  grantType?: "authorization_code" | "client_credentials" | "refresh_token";
  code?: string;
  redirectUri?: string;
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  scopes?: string[];
}

export interface McpOAuthExchangeResult {
  server: McpServerSummary;
  expiresAt?: number;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

export interface McpToolDescriptor {
  serverId: string;
  serverName: string;
  toolName: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpToolCallResult {
  text: string;
  isError: boolean;
}
