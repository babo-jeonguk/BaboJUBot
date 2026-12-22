import path from "node:path";

export class OrganizationIdRefusal extends Error {
  override readonly name = "OrganizationIdRefusal";
  readonly code = "ORGANIZATION_ID_NOT_UUID";
  readonly organizationId: string;
  constructor(organizationId: string) {
    super("organization id must be a UUID");
    this.organizationId = organizationId;
  }
}

export function connectionFolders(dataDir: string, connectionId: string) {
  const connection = path.resolve(dataDir, "providers", connectionId);
  return {
    connection,
    organization(organizationId: string) {
      if (!/^[0-9a-f-]{36}$/i.test(organizationId))
        throw new OrganizationIdRefusal(organizationId);
      return path.join(connection, "organizations", organizationId);
    },
  };
}
