import { countSql, projectionSql } from './sql.ts';

const visibilityFile = 'channels/visibility.rs';
const membersFile = 'auth/member_queries.rs';
const policyFile = 'auth/authorization.rs';
const rolesFile = 'auth/identity.rs';
export const cReadSources = [visibilityFile, membersFile, policyFile, rolesFile].map(file => 'server/src/' + file);

function visibilitySql(source: (file: string) => string) {
  const visibility = source(visibilityFile);
  const predicate = /fn visible_channel_sql\(\) -> String \{\s*let public_roles = auth::authorization::channel_roles_sql\(false\);\s*let explicit_roles = auth::authorization::channel_roles_sql\(true\);\s*format!\(\s*"([^"]+)"\s*\)\s*\}/.exec(visibility)?.[1];
  const inner = /fn visibility_sql\(member_sql: &str, channel_parameter: &str\) -> String \{\s*let visible = visible_channel_sql\(\);\s*format!\(\s*"([^"]+)"\s*\)\s*\}/.exec(visibility)?.[1];
  const outer = /fn member_visibility_sql\(lock: bool\) -> String \{\s*format!\(\s*"([^"]+)",\s*visibility_sql\(&auth::member_queries::current_member_sql\(lock\), "\$4"\)\s*\)\s*\}/.exec(visibility)?.[1];
  const members = source(membersFile);
  const active = /const ACTIVE_MEMBERS_SQL: &str = "([^"]+)";/.exec(members)?.[1];
  const current = /fn current_member_sql\(lock: bool\) -> String \{\s*let locking = if lock \{ " FOR SHARE" \} else \{ "" \};\s*format!\("([^"]+)"\)\s*\}/.exec(members)?.[1];
  const policy = source(policyFile);
  const roles = source(rolesFile);
  // These are the role lists emitted by channel_roles_sql for public and explicit access.
  const roleListsMatch = roles.includes('[Role::Owner, Role::Admin, Role::Member, Role::Guest]')
    && policy.includes('policy_roles_sql(Action::ReadChannel, !explicit, explicit, false)')
    && policy.includes('let visible = channel_member || (public && !matches!(role, Role::Guest));')
    && policy.includes('Action::ReadChannel => visible,')
    && policy.includes(`Role::Owner => "'owner'",
            Role::Admin => "'admin'",
            Role::Member => "'member'",
            Role::Guest => "'guest'",`);
  if (!predicate || !inner || !outer || !active || !current || !roleListsMatch) {
    throw new Error('hybrid C projection visibility source drift');
  }
  const expand = (template: string, values: Record<string, string>) =>
    template.replace(/\\\r?\n\s*/g, '').replace(/\{([^{}]*)\}/g, (_, key: string) => {
      if (!Object.hasOwn(values, key)) throw new Error(`unexpected projection visibility placeholder {${key}}`);
      return values[key];
    });
  const visible = expand(predicate, { public_roles: "'owner','admin','member'", explicit_roles: "'owner','admin','member','guest'" });
  const member = expand(current, { ACTIVE_MEMBERS_SQL: active, locking: '' });
  return expand(outer, { '': expand(inner, { channel_parameter: '$4', visible, member_sql: member }) });
}

export function cReadSql(source: (file: string) => string) {
  const visibility = visibilitySql(source);
  return { counts: countSql(source), projection: projectionSql(source, false, visibility),
    newer: projectionSql(source, true, visibility) };
}
