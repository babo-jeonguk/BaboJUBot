import path from "node:path";

export function connectionFolders(dataDir: string, connectionId: string) {
  const connection = path.resolve(dataDir, "providers", connectionId);
  return {
    connection,
    organization(organizationId: string) {
      if (!/^[0-9a-f-]{36}$/i.test(organizationId))
        throw new Error("organization id must be a UUID");
      return path.join(connection, "organizations", organizationId);
    },
  };
}
