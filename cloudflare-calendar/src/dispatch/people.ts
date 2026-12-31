/// <reference types="@cloudflare/workers-types" />
// Who is on which crew (owner rule 2026-12-31): a person may be on several crews and has one day. The crew app says who is where; an
// older one sends no members, and then only the crew itself is counted, as before. The check is in store.ts (slotFree, clashMessage).
import type { Env } from '../tenant'
import { assigneeKey, cleanAssignee, crewsIn } from './rules'

export type Crew = { id: string; name: string; members?: Array<{ id: string; name: string }>; retired?: true }
/** `others`: every other name that puts this person to work: their own, and the crews they are on besides the one being booked. `all`: that too. */
export type Person = { name: string; others: string[]; all: string[] }
/** For one booking: the people it keeps busy, the job it is for, and how the day is shared. `limit`: repairs a day (null = not a repair). */
export type Shared = { people: Person[]; own: string; crewWork: boolean; limit: number | null }

/** Is this a crew, or somebody on one? */
const onCrew = (crews: Crew[], assignee: string) => { const said = [assigneeKey(assignee), ...crewsIn(assignee).map(assigneeKey)]; return crews.some((crew) => [crew, ...(crew.members ?? [])].some((x) => said.includes(assigneeKey(x.name)))) }
export function peopleIn(crews: Crew[], assignee: string): Person[] {
  const said = [...new Set([assigneeKey(assignee), ...crewsIn(assignee).map(assigneeKey)])]; const booked = crews.filter((crew) => said.includes(assigneeKey(crew.name)))
  const found = new Map<string, string>()
  for (const crew of booked) for (const member of crew.members ?? []) found.set(member.id, member.name)
  // Booked by a person's own name, alone or next to a crew ("Crew 1, Jesus Cazares"): that person, whatever crews they are on.
  for (const crew of crews) for (const member of crew.members ?? []) if (said.includes(assigneeKey(member.name))) found.set(member.id, member.name)
  return [...found].map(([id, name]) => {
    const all = [...new Set([assigneeKey(name), ...crews.filter((crew) => crew.members?.some((member) => member.id === id)).map((crew) => assigneeKey(crew.name))])]
    return { name: cleanAssignee(name), others: all.filter((key) => key !== assigneeKey(assignee)), all }
  }).filter((person) => person.others.length)
}

/** The crew app's crews, with the retired ones that still have days booked: those days keep their people busy. */
let known: Crew[] | null = null
export async function crewsNow(env: Env): Promise<Crew[]> {
  const got = await env.CREW!.catalog(); known = [...got.crews, ...(got.retired ?? []).map((crew) => ({ ...crew, retired: true as const }))]; return known
}
export const CREW_WORK = ['Installation', 'Repair']
/** null = the crew app did not say who is on the crew, so this may not be booked. A visit that is no crew work is then checked with the last
 *  answer it gave: somebody who is on no crew there (a salesperson's appointment) does not wait for the crew app, crew people do. */
export async function sharedOf(env: Env, assignee: string, service: string | null | undefined, own: string | null | undefined, limit?: number): Promise<Shared | null> {
  const crewWork = CREW_WORK.includes(service ?? ''); const shared = { own: own ?? '', crewWork, limit: service === 'Repair' ? limit ?? 1 : null }
  if (!env.CREW || !assignee.trim()) return { ...shared, people: [] }
  try { return { ...shared, people: peopleIn(await crewsNow(env), assignee) } }
  catch (caught) { console.error('crew_people_failed', String(caught).slice(0, 200)); return crewWork || !known || onCrew(known, assignee) ? null : { ...shared, people: [] } }
}
export const PEOPLE_UNREAD = 'The Crew app did not say who is on this crew, so nobody can tell if one of them is already booked. Nothing was saved. Try again in a minute.'
