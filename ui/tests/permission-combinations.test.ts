import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionCombinationDetector, PermissionMembership } from '../apps/explorer/src/app/permission-combinations.ts';
import { SecurityDirectory } from '../apps/explorer/src/app/permissions.ts';
import type { PermissionSource, SecurityBodies } from '../apps/explorer/src/app/permissions.ts';
import { checkEntity } from '../apps/explorer/src/app/permission-check.ts';
import type { CheckContext } from '../apps/explorer/src/app/permission-check.ts';
import { ServiceCallIndex, UiUsageIndex } from '../apps/explorer/src/app/service-usage.ts';
import { TwxApi } from '../apps/explorer/src/app/twx-api.ts';

const bodies: SecurityBodies = {
  groups: [
    { name: 'App.Visible', members: [{ name: 'alice', type: 'User' }, { name: 'carol', type: 'User' }] },
    { name: 'App.Workers', members: [{ name: 'alice', type: 'User' }, { name: 'carol', type: 'User' }] },
    { name: 'App.Readers', members: [{ name: 'bob', type: 'User' }] },
    { name: 'App.Writers', members: [{ name: 'bob', type: 'User' }] },
    { name: 'App.VisibleParent', members: [{ name: 'App.Visible', type: 'Group' }] },
    { name: 'Administrators', members: [{ name: 'admin', type: 'User' }] },
    { name: 'App.CycleA', members: [{ name: 'App.CycleB', type: 'Group' }, { name: 'cycle-user', type: 'User' }] },
    { name: 'App.CycleB', members: [{ name: 'App.CycleA', type: 'Group' }] },
  ],
  roles: [
    { name: 'App.Role.Workers', members: { Group: { 'App.Workers': {} }, PermissionGroup: { 'App.PG.Invoke': {} } } },
    { name: 'App.Role.Readers', members: { Group: { 'App.Readers': {} }, PermissionGroup: { 'App.PG.Read': {} } } },
    { name: 'App.Role.Writers', members: { Group: { 'App.Writers': {} }, PermissionGroup: { 'App.PG.Write': {} } } },
  ],
  permissionGroups: [
    { name: 'App.PG.Invoke', members: { PermissionGroup: {} }, entityPermissions: {} },
    { name: 'App.PG.Read', members: { PermissionGroup: {} }, entityPermissions: {} },
    { name: 'App.PG.Write', members: { PermissionGroup: {} }, entityPermissions: {} },
  ],
  organizations: [{
    name: 'Acme',
    connections: [{ from: '', to: 'Acme' }, { from: 'Acme', to: 'EMEA' }],
    organizationalUnits: {
      Acme: { name: 'Acme', members: [{ name: 'App.VisibleParent', type: 'Group' }] },
      EMEA: { name: 'EMEA', members: [] },
    },
  }],
};

const principal = (name: string, type: string, permitted = true) => ({ name, type, isPermitted: permitted });
const permission = (resourceName: string, ServiceInvoke: any[] = [], PropertyRead: any[] = [], PropertyWrite: any[] = []) =>
  ({ resourceName, ServiceInvoke, PropertyRead, PropertyWrite, EventInvoke: [], EventSubscribe: [] });

const serviceSources: PermissionSource[] = [{
  label: 'Thing App.Api',
  visibility: { Visibility: [principal('Acme:EMEA', 'OrganizationalUnit', false)] },
  runTime: { permissions: [permission('Work', [principal('App.PG.Invoke', 'PermissionGroup')])] },
}];

test('visibility from one group and invoke from another produce a combined-access finding', () => {
  const detector = new PermissionCombinationDetector(bodies, ['alice', 'carol', 'admin']);
  const findings = detector.find(serviceSources, { kind: 'service-invoke', resource: 'Work' });
  assert.deepEqual(findings.map((finding) => [finding.user, finding.groups]), [
    ['alice', ['App.Visible', 'App.Workers']],
    ['carol', ['App.Visible', 'App.Workers']],
  ]);
  const prerequisites = findings[0].prerequisites;
  assert.deepEqual(prerequisites.map((item) => [item.permission, item.status]), [['Visibility', 'allowed'], ['ServiceInvoke', 'allowed']]);
  assert.match(prerequisites[0].evidence[0], /App.Visible/);
  assert.match(prerequisites[1].evidence[0], /App.Workers/);
});

test('the same group, a fixed baseline, or Administrators do not produce false findings', () => {
  const detector = new PermissionCombinationDetector({
    ...bodies,
    groups: [
      ...bodies.groups,
      { name: 'App.Complete', members: [{ name: 'complete', type: 'User' }] },
      { name: 'App.Other', members: [{ name: 'complete', type: 'User' }] },
    ],
    roles: [
      ...bodies.roles,
      { name: 'App.Role.Complete', members: { Group: { 'App.Complete': {} }, PermissionGroup: { 'App.PG.Invoke': {} } } },
      { name: 'App.Role.User', members: { User: { fixed: {} }, PermissionGroup: { 'App.PG.Invoke': {} } } },
    ],
  }, ['complete', 'fixed', 'admin']);
  const completeSources: PermissionSource[] = [{
    label: 'Thing Complete',
    visibility: { Visibility: [principal('App.Complete', 'Group')] },
    runTime: { permissions: [permission('Work', [principal('App.PG.Invoke', 'PermissionGroup')])] },
  }];
  assert.deepEqual(detector.find(completeSources, { kind: 'service-invoke', resource: 'Work' }), []);
  const fixedSources: PermissionSource[] = [{
    label: 'Thing Fixed',
    visibility: { Visibility: [principal('fixed', 'User')] },
    runTime: { permissions: [permission('Work', [principal('fixed', 'User')])] },
  }];
  assert.deepEqual(detector.find(fixedSources, { kind: 'service-invoke', resource: 'Work' }), []);
  assert.equal(detector.isAdministrator('admin'), true);
});

test('denial precedence and named resource precedence match ThingWorx', () => {
  const namedAllow = structuredClone(serviceSources);
  namedAllow[0].runTime.permissions.push(permission('*', [principal('App.Visible', 'Group', false)]));
  const detector = new PermissionCombinationDetector(bodies, ['alice']);
  assert.equal(detector.find(namedAllow, { kind: 'service-invoke', resource: 'Work' }).length, 1,
    'a named allow beats a wildcard deny');

  const exactDeny = structuredClone(serviceSources);
  exactDeny[0].runTime.permissions[0].ServiceInvoke.push(principal('App.Visible', 'Group', false));
  assert.deepEqual(detector.find(exactDeny, { kind: 'service-invoke', resource: 'Work' }), [],
    'an exact deny wins over an exact allow');

  const otherUserExact = [{
    ...serviceSources[0],
    runTime: { permissions: [
      permission('Work', [principal('outsider', 'User')]),
      permission('*', [principal('App.PG.Invoke', 'PermissionGroup')]),
    ] },
  }];
  assert.equal(new PermissionCombinationDetector(bodies, ['alice', 'carol'])
    .find(otherUserExact, { kind: 'service-invoke', resource: 'Work' }).length, 2,
    'an exact grant to another user does not hide the wildcard grant for alice and carol');
});

test('property writes require visibility, read and write and can need three groups', () => {
  const detector = new PermissionCombinationDetector({
    ...bodies,
    groups: [...bodies.groups, { name: 'App.VisibleAndRead', members: [] }, { name: 'App.VisibleBob', members: [{ name: 'bob', type: 'User' }] }],
  }, ['bob']);
  const sources: PermissionSource[] = [{
    label: 'Thing App.Settings',
    visibility: { Visibility: [principal('App.VisibleBob', 'Group')] },
    runTime: { permissions: [permission('region', [], [principal('App.PG.Read', 'PermissionGroup')], [principal('App.PG.Write', 'PermissionGroup')])] },
  }];
  const findings = detector.find(sources, { kind: 'property-write', resource: 'region' });
  assert.deepEqual(findings.map((finding) => finding.groups), [['App.Readers', 'App.VisibleBob', 'App.Writers']]);
});

test('nested group cycles terminate and still attribute a direct group', () => {
  const membership = new PermissionMembership(bodies);
  assert.deepEqual(membership.directGroupsOf('cycle-user'), ['App.CycleA']);
  const roots = new Set(['App.CycleA']);
  const path = membership.principalPath({ type: 'Group', name: 'App.CycleB' }, 'cycle-user', roots);
  assert.equal(path.groups[0], 'App.CycleA');
  assert.match(path.text[0], /App.CycleA -> App.CycleB/);
});

test('checkEntity integrates fake REST security bodies, entity grants and combined access', async () => {
  const originals = globalThis.fetch;
  const securityLists: Record<string, any[]> = {
    Roles: bodies.roles,
    PermissionGroups: bodies.permissionGroups,
    Groups: bodies.groups,
    Organizations: bodies.organizations,
  };
  globalThis.fetch = (async (input: string) => {
    const path = String(input).replace('http://twx/Thingworx/', '');
    if (path === 'Users?maxItems=20000') return jsonResponse({ rows: [{ name: 'alice' }, { name: 'carol' }] });
    if (path.startsWith('Resources/CollectionFunctions/Services/')) return jsonResponse({ permissions: [], Visibility: [] });
    if (path === 'Things/App.Api') return jsonResponse({
      name: 'App.Api', thingTemplate: '',
      effectiveShape: {
        serviceDefinitions: { Work: { sourceType: 'Unknown' } },
        propertyDefinitions: {},
      },
      thingShape: { serviceImplementations: { Work: { handlerName: 'Script' } } },
      visibilityPermissions: serviceSources[0].visibility,
      runTimePermissions: serviceSources[0].runTime,
    });
    for (const [collection, values] of Object.entries(securityLists)) {
      if (path === `${collection}?maxItems=20000`) return jsonResponse({ rows: values.map((value) => ({ name: value.name })) });
      const body = values.find((value) => `${collection}/${value.name}` === path);
      if (body) return jsonResponse(body);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const api = new TwxApi({ baseUrl: 'http://twx/Thingworx' });
    const security = await api.securityBodies();
    assert.ok(security);
    const context: CheckContext = {
      directory: new SecurityDirectory(security),
      combinations: new PermissionCombinationDetector(security, ['alice', 'carol']),
      calls: new ServiceCallIndex(),
      ui: new UiUsageIndex(),
    };
    const report = await checkEntity(api, { type: 'Thing', name: 'App.Api' }, context);
    assert.equal(report.readable, true);
    assert.equal(report.services[0].service, 'Work');
    assert.equal(report.combinations.length, 2);
    assert.deepEqual(report.services[0].combinedAccess.map((finding) => finding.user), ['alice', 'carol']);
  } finally {
    globalThis.fetch = originals;
  }
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}
