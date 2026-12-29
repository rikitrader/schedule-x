/// <reference types="@cloudflare/workers-types" />
import { t } from './i18n'
import { locale, type Env } from './tenant'
import { json } from './util'

// Two people on one event (MiPolitico and Mozaico; the WCPR board has its own check): the page sends the number of the
// copy it shows. An older one is refused instead of overwriting the newer. A caller that sends no number works as before.
export const outdated = (seen: unknown, current: number) => seen !== undefined && seen !== null && Number(seen) !== Number(current)
export const changedMeanwhile = (env: Env) => json({ error: t(locale(env), 'changedMeanwhile'), changed: true }, 409)
export const copyWritten = (workspaceId: string, id: string, revision: number, now: string) => ({ sql: 'EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=? AND revision=? AND updated_at=?)', values: [workspaceId, id, revision, now] as unknown[] })
export const copyGone = (workspaceId: string, id: string) => ({ sql: 'NOT EXISTS (SELECT 1 FROM calendar_events WHERE workspace_id=? AND id=?)', values: [workspaceId, id] as unknown[] })
