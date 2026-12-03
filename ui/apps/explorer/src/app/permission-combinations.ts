import type { Grant, PermissionSource, Principal, SecurityBodies } from './permissions.ts';
import { runTimeGrants, visibilityGrants } from './permissions.ts';

export type CombinedCapability =
  | { kind: 'service-invoke'; resource: string }
  | { kind: 'property-read'; resource: string }
  | { kind: 'property-write'; resource: string };

export interface CombinedPrerequisite {
  permission: string;
  resource: string;
  status: 'allowed' | 'denied' | 'missing';
  /** Grant sources and membership paths at the winning resource specificity. */
  evidence: string[];
}

export interface CombinedAccessFinding {
  user: string;
  capability: CombinedCapability;
  label: string;
  groups: string[];
  prerequisites: CombinedPrerequisite[];
}

interface MembershipPath {
  fixed: boolean;
  groups: string[];
  text: string[];
}

interface PermissionResult {
  status: 'allowed' | 'denied' | 'missing';
  evidence: string[];
}

interface CapabilityResult {
  effective: boolean;
  prerequisites: CombinedPrerequisite[];
}

/** Resolves ThingWorx principals to users and records which direct user-group assignments provide each path. */
export class PermissionMembership {
  private readonly directGroups = new Map<string, string[]>();
  private readonly groups = new Map<string, Principal[]>();
  private readonly groupParents = new Map<string, Set<string>>();
  private readonly roles = new Map<string, Principal[]>();
  private readonly permissionGroupParents = new Map<string, Set<string>>();
  private readonly units = new Map<string, { parent: string; members: Principal[] }>();
  private readonly organizationUnits = new Map<string, Set<string>>();

  constructor(bodies: SecurityBodies) {
    for (const group of bodies.groups) {
      if (!group?.name) continue;
      const members = principals(group.members);
      this.groups.set(group.name, members);
      for (const member of members) {
        if (member.type === 'Group') addTo(this.groupParents, member.name, group.name);
      }
    }
    for (const role of bodies.roles) {
      if (role?.name) this.roles.set(role.name, membersOf(role.members));
    }
    for (const permissionGroup of bodies.permissionGroups) {
      if (!permissionGroup?.name) continue;
      for (const child of Object.keys(permissionGroup.members?.PermissionGroup ?? {})) {
        addTo(this.permissionGroupParents, child, permissionGroup.name);
      }
    }
    for (const organization of bodies.organizations) {
      if (!organization?.name) continue;
      const unitNames = new Set<string>();
      for (const [key, unit] of Object.entries<any>(organization.organizationalUnits ?? {})) {
        const name = unit?.name ?? key;
        const unitKey = `${organization.name}:${name}`;
        unitNames.add(unitKey);
        this.units.set(unitKey, { parent: '', members: principals(unit?.members) });
      }
      for (const connection of organization.connections ?? []) {
        if (!connection?.to) continue;
        const childKey = `${organization.name}:${connection.to}`;
        const current = this.units.get(childKey);
        if (current) current.parent = connection.from ? `${organization.name}:${connection.from}` : '';
      }
      this.organizationUnits.set(organization.name, unitNames);
    }
  }

  /** Groups whose body directly contains the user. These are the assignments a combined-access baseline varies. */
  directGroupsOf(user: string): string[] {
    const cached = this.directGroups.get(user);
    if (cached) return cached;
    const found: string[] = [];
    for (const [group, members] of this.groups) {
      if (members.some((member) => member.type === 'User' && member.name === user)) found.push(group);
    }
    const sorted = found.sort();
    this.directGroups.set(user, sorted);
    return sorted;
  }

  /** The user is a platform Administrator and therefore bypasses normal grant and deny evaluation. */
  isAdministrator(user: string): boolean {
    if (user === 'Administrator') return true;
    const direct = new Set(this.directGroupsOf(user));
    return this.principalPath({ name: 'Administrators', type: 'Group' }, user, direct).fixed
      || this.principalPath({ name: 'Administrators', type: 'Group' }, user, direct).groups.length > 0;
  }

  principalPath(principal: Principal, user: string, directGroups: ReadonlySet<string>): MembershipPath {
    const activeGroups = this.activeGroups(directGroups);
    switch (principal.type) {
      case 'User':
        return principal.name === user ? { fixed: true, groups: [], text: [`direct user ${user}`] } : emptyPath();
      case 'Group':
        return this.groupPath(principal.name, directGroups, activeGroups);
      case 'Role':
        return this.rolePath(principal.name, user, directGroups, activeGroups);
      case 'PermissionGroup':
        return this.permissionGroupPath(principal.name, user, directGroups, activeGroups);
      case 'OrganizationalUnit':
        return this.unitPath(principal.name, user, directGroups, activeGroups);
      case 'Organization':
        return this.organizationPath(principal.name, user, directGroups, activeGroups);
      default:
        return emptyPath();
    }
  }

  private activeGroups(directGroups: ReadonlySet<string>): Set<string> {
    const active = new Set(directGroups);
    const queue = [...directGroups];
    while (queue.length) {
      const group = queue.shift() as string;
      for (const parent of this.groupParents.get(group) ?? []) {
        if (active.has(parent)) continue;
        active.add(parent);
        queue.push(parent);
      }
    }
    return active;
  }

  private groupPath(group: string, directGroups: ReadonlySet<string>, activeGroups: ReadonlySet<string>): MembershipPath {
    if (!activeGroups.has(group)) return emptyPath();
    const paths = [...this.pathsFromDirectGroups(group, directGroups)];
    return { fixed: false, groups: paths.map((path) => path[0]), text: paths.map((path) => path.join(' -> ')) };
  }

  private pathsFromDirectGroups(group: string, directGroups: ReadonlySet<string>): string[][] {
    const paths: string[][] = [];
    const queue: { group: string; path: string[] }[] = [...directGroups].map((root) => ({ group: root, path: [root] }));
    const bestLength = new Map<string, number>();
    while (queue.length) {
      const current = queue.shift() as { group: string; path: string[] };
      if (current.group === group) { paths.push(current.path); continue; }
      for (const parent of this.groupParents.get(current.group) ?? []) {
        const nextLength = current.path.length + 1;
        if ((bestLength.get(parent) ?? Number.POSITIVE_INFINITY) <= nextLength) continue;
        bestLength.set(parent, nextLength);
        queue.push({ group: parent, path: [...current.path, parent] });
      }
    }
    return paths;
  }

  private rolePath(role: string, user: string, directGroups: ReadonlySet<string>, activeGroups: ReadonlySet<string>): MembershipPath {
    const members = this.roles.get(role) ?? [];
    return mergePaths(members
      .filter((member) => member.type === 'User' && member.name === user
        || member.type === 'Group' && activeGroups.has(member.name))
      .map((member) => {
        const path = member.type === 'Group'
          ? this.groupPath(member.name, directGroups, activeGroups)
          : { fixed: true, groups: [], text: [`direct role ${role}`] };
        return prefixPath(path, `role ${role}`);
      }));
  }

  private permissionGroupPath(
    permissionGroup: string, user: string, directGroups: ReadonlySet<string>, activeGroups: ReadonlySet<string>,
  ): MembershipPath {
    const containing = this.permissionGroupsContaining(permissionGroup);
    const paths: MembershipPath[] = [];
    for (const [role, members] of this.roles) {
      if (!members.some((member) => member.type === 'PermissionGroup' && containing.has(member.name))) continue;
      const path = this.rolePath(role, user, directGroups, activeGroups);
      if (hasPath(path)) paths.push(prefixPath(path, `permission group ${permissionGroup}`));
    }
    return mergePaths(paths);
  }

  private permissionGroupsContaining(permissionGroup: string): Set<string> {
    const found = new Set<string>([permissionGroup]);
    const queue = [permissionGroup];
    while (queue.length) {
      const child = queue.shift() as string;
      for (const parent of this.permissionGroupParents.get(child) ?? []) {
        if (found.has(parent)) continue;
        found.add(parent);
        queue.push(parent);
      }
    }
    return found;
  }

  private unitPath(unit: string, user: string, directGroups: ReadonlySet<string>, activeGroups: ReadonlySet<string>): MembershipPath {
    const paths: MembershipPath[] = [];
    let current: string | undefined = unit;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const members = this.units.get(current)?.members ?? [];
      for (const member of members) {
        if (member.type === 'User' && member.name === user) paths.push({ fixed: true, groups: [], text: [`direct unit ${current}`] });
        if (member.type === 'Group' && activeGroups.has(member.name)) {
          paths.push(prefixPath(this.groupPath(member.name, directGroups, activeGroups), `unit ${current}`));
        }
      }
      current = this.units.get(current)?.parent;
    }
    return mergePaths(paths);
  }

  private organizationPath(
    organization: string, user: string, directGroups: ReadonlySet<string>, activeGroups: ReadonlySet<string>,
  ): MembershipPath {
    const paths = [...(this.organizationUnits.get(organization) ?? [])]
      .map((unit) => this.unitPath(unit, user, directGroups, activeGroups));
    return mergePaths(paths);
  }
}

/**
 * Finds effective capabilities that exist for a user's actual direct group assignments, but not for the fixed baseline
 * or any one group. A finding contains one deterministic inclusion-minimal witness, not a claim that the list is exhaustive.
 */
export class PermissionCombinationDetector {
  private readonly membership: PermissionMembership;
  private readonly users: string[];
  private readonly principalHolders = new Map<string, Set<string>>();

  constructor(bodies: SecurityBodies, users: string[]) {
    this.membership = new PermissionMembership(bodies);
    this.users = [...new Set(users)].sort();
  }

  directGroupsOf(user: string): string[] {
    return this.membership.directGroupsOf(user);
  }

  isAdministrator(user: string): boolean {
    return this.membership.isAdministrator(user);
  }

  find(sources: PermissionSource[], capability: CombinedCapability): CombinedAccessFinding[] {
    const findings: CombinedAccessFinding[] = [];
    for (const user of this.candidateUsers(sources, capability)) {
      if (this.membership.isAdministrator(user)) continue;
      const allGroups = this.membership.directGroupsOf(user);
      if (allGroups.length < 2) continue;
      const baseline = this.evaluate(sources, capability, user, new Set());
      if (baseline.effective) continue;
      if (allGroups.some((group) => this.evaluate(sources, capability, user, new Set([group])).effective)) continue;
      const full = this.evaluate(sources, capability, user, new Set(allGroups));
      if (!full.effective) continue;
      let witness = [...allGroups];
      for (const group of allGroups) {
        const candidate = witness.filter((name) => name !== group);
        if (this.evaluate(sources, capability, user, new Set(candidate)).effective) witness = candidate;
      }
      if (witness.length < 2) continue;
      const result = this.evaluate(sources, capability, user, new Set(witness));
      findings.push({
        user, capability, label: capabilityLabel(capability), groups: witness,
        prerequisites: result.prerequisites,
      });
    }
    return findings;
  }

  private candidateUsers(sources: PermissionSource[], capability: CombinedCapability): string[] {
    const requirements = this.requirementGrants(sources, capability);
    let candidates: Set<string> | null = null;
    for (const grants of requirements) {
      const allowingPrincipals = grants.filter((grant) => grant.permitted);
      const holders = new Set<string>();
      for (const grant of allowingPrincipals) {
        for (const user of this.usersForPrincipal(grant)) holders.add(user);
      }
      if (candidates === null) {
        candidates = holders;
      } else {
        const overlap = new Set<string>();
        for (const user of candidates) if (holders.has(user)) overlap.add(user);
        candidates = overlap;
      }
      if (!candidates.size) return [];
    }
    return candidates ? [...candidates].sort() : [];
  }

  private requirementGrants(sources: PermissionSource[], capability: CombinedCapability): Grant[][] {
    const visibility = visibilityGrants(sources);
    if (capability.kind === 'service-invoke') {
      return [visibility, runTimeGrants(sources, 'ServiceInvoke', capability.resource)];
    }
    const read = runTimeGrants(sources, 'PropertyRead', capability.resource);
    if (capability.kind === 'property-read') return [visibility, read];
    return [
      visibility,
      read,
      runTimeGrants(sources, 'PropertyWrite', capability.resource),
    ];
  }

  private usersForPrincipal(principal: Principal): string[] {
    const key = `${principal.type}:${principal.name}`;
    const cached = this.principalHolders.get(key);
    if (cached) return [...cached];
    const holders = new Set<string>();
    for (const user of this.users) {
      const directGroups = new Set(this.membership.directGroupsOf(user));
      if (hasPath(this.membership.principalPath(principal, user, directGroups))) holders.add(user);
    }
    this.principalHolders.set(key, holders);
    return [...holders];
  }

  private evaluate(
    sources: PermissionSource[], capability: CombinedCapability, user: string, directGroups: ReadonlySet<string>,
  ): CapabilityResult {
    const permission = (name: string, resource = '', visibility = false): CombinedPrerequisite => {
      const grants = visibility
        ? visibilityGrants(sources)
        : runTimeGrants(sources, name, capability.resource);
      const result = this.resolve(grants, user, directGroups, capability.resource, visibility);
      return { permission: visibility ? 'Visibility' : name, resource, status: result.status, evidence: result.evidence };
    };
    let prerequisites: CombinedPrerequisite[];
    if (capability.kind === 'service-invoke') {
      prerequisites = [permission('Visibility', '', true), permission('ServiceInvoke', capability.resource)];
    } else if (capability.kind === 'property-read') {
      prerequisites = [permission('Visibility', '', true), permission('PropertyRead', capability.resource)];
    } else {
      prerequisites = [
        permission('Visibility', '', true),
        permission('PropertyRead', capability.resource),
        permission('PropertyWrite', capability.resource),
      ];
    }
    return { effective: prerequisites.every((requirement) => requirement.status === 'allowed'), prerequisites };
  }

  private resolve(
    grants: Grant[], user: string, directGroups: ReadonlySet<string>, resource: string, visibility: boolean,
  ): PermissionResult {
    const withPaths = grants.map((grant) => ({
      grant,
      path: this.membership.principalPath(grant, user, directGroups),
    })).filter(({ path }) => hasPath(path));
    const exact = withPaths.filter(({ grant }) => grant.resource === resource);
    const applicable = visibility ? withPaths : exact.length ? exact : withPaths.filter(({ grant }) => grant.resource === '*');
    const allowed: string[] = [];
    const denied: string[] = [];
    for (const { grant, path } of applicable) {
      const evidence = `${grant.permitted ? 'allow' : 'deny'} ${grant.type} ${grant.name} — ${grant.source}${path.text.length ? ` via ${path.text.join('; ')}` : ''}`;
      if (visibility || grant.permitted) allowed.push(evidence);
      else denied.push(evidence);
    }
    if (!visibility && denied.length) return { status: 'denied', evidence: denied.concat(allowed) };
    if (allowed.length) return { status: 'allowed', evidence: allowed };
    return { status: 'missing', evidence: [] };
  }
}

function capabilityLabel(capability: CombinedCapability): string {
  if (capability.kind === 'service-invoke') return `Invoke ${capability.resource}`;
  if (capability.kind === 'property-read') return `Read property ${capability.resource}`;
  return `Write property ${capability.resource}`;
}

function principals(members: any[]): Principal[] {
  return (members ?? []).filter((member) => member?.name)
    .map((member) => ({ name: member.name, type: member.type ?? 'User' }));
}

function membersOf(members: any): Principal[] {
  const found: Principal[] = [];
  for (const [type, byName] of Object.entries<any>(members ?? {})) {
    for (const name of Object.keys(byName ?? {})) found.push({ name, type });
  }
  return found;
}

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key) ?? new Set<string>();
  values.add(value);
  map.set(key, values);
}

function emptyPath(): MembershipPath {
  return { fixed: false, groups: [], text: [] };
}

function hasPath(path: MembershipPath): boolean {
  return path.fixed || path.groups.length > 0;
}

function prefixPath(path: MembershipPath, prefix: string): MembershipPath {
  return { ...path, text: path.text.map((text) => `${text} -> ${prefix}`) };
}

function mergePaths(paths: MembershipPath[]): MembershipPath {
  return {
    fixed: paths.some((path) => path.fixed),
    groups: [...new Set(paths.flatMap((path) => path.groups))].sort(),
    text: [...new Set(paths.flatMap((path) => path.text))].sort(),
  };
}
