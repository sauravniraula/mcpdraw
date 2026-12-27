-- An AI app can work in several workspaces of the person. See docs/cloud/MCP.md.

DROP TRIGGER member_deleted_grants;

CREATE TABLE mcp_grant_new (
  id TEXT PRIMARY KEY NOT NULL,
  user TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  -- 1 for every workspace the person is in, also later ones. Otherwise they are in mcp_reach.
  everything INTEGER NOT NULL DEFAULT 0,
  -- The id of a registered app, or an address.
  client TEXT NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('read', 'edit')),
  created INTEGER NOT NULL,
  used INTEGER,
  -- Until it is redeemed: what has to come with the code. The code itself stays, to notice a second use.
  code TEXT NOT NULL UNIQUE,
  code_expires INTEGER NOT NULL,
  challenge TEXT NOT NULL,
  redirect TEXT NOT NULL,
  redeemed INTEGER NOT NULL DEFAULT 0,
  token TEXT UNIQUE,
  token_expires INTEGER,
  refresh TEXT UNIQUE,
  refresh_expires INTEGER
);
INSERT INTO mcp_grant_new (id, user, client, name, host, access, created, used, code, code_expires, challenge, redirect, redeemed, token, token_expires, refresh, refresh_expires)
  SELECT id, user, client, name, host, access, created, used, code, code_expires, challenge, redirect, redeemed, token, token_expires, refresh, refresh_expires FROM mcp_grant;

CREATE TABLE mcp_reach (
  grant_id TEXT NOT NULL REFERENCES mcp_grant_new(id) ON DELETE CASCADE,
  workspace TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  PRIMARY KEY (grant_id, workspace)
) WITHOUT ROWID;
INSERT INTO mcp_reach (grant_id, workspace) SELECT id, workspace FROM mcp_grant;

-- Dropping a table deletes its rows, and those that belong to them. So the replaced tokens move first.
CREATE TABLE mcp_replaced_new (
  refresh TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL REFERENCES mcp_grant_new(id) ON DELETE CASCADE,
  at INTEGER NOT NULL
);
INSERT INTO mcp_replaced_new (refresh, grant_id, at) SELECT refresh, grant_id, at FROM mcp_replaced;
DROP TABLE mcp_replaced;
DROP TABLE mcp_grant;
-- This also changes the references of the two others.
ALTER TABLE mcp_grant_new RENAME TO mcp_grant;
ALTER TABLE mcp_replaced_new RENAME TO mcp_replaced;

CREATE INDEX mcp_grant_user ON mcp_grant (user);
CREATE INDEX mcp_reach_workspace ON mcp_reach (workspace);
CREATE INDEX mcp_replaced_grant ON mcp_replaced (grant_id);
CREATE INDEX mcp_replaced_at ON mcp_replaced (at);

-- Someone who comes back into a workspace later does not bring the apps that were let into it before. An app with nothing left has ended.
CREATE TRIGGER member_deleted_grants AFTER DELETE ON member
BEGIN
  DELETE FROM mcp_reach WHERE workspace = OLD.organizationId AND grant_id IN (SELECT id FROM mcp_grant WHERE user = OLD.userId);
  DELETE FROM mcp_grant WHERE user = OLD.userId AND everything = 0 AND NOT EXISTS (SELECT 1 FROM mcp_reach WHERE grant_id = mcp_grant.id);
END;
