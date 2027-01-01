/// <reference types="@cloudflare/workers-types" />
// Who is on which crew (owner rule 2026-12-31): a person may be on several crews and has one day. The crew app says who is where; an
// older one sends no members, and then only the crew itself is counted, as before. The check is in store.ts (slotFree, clashMessage).
import { Temporal } from 'temporal-polyfill'
import type { Env } from '../tenant'
import { assigneeKey, cleanAssignee, crewsIn } from './rules'

export type Crew = { id: string; name: string; nicknames?: string[]; members?: Array<{ id: string; name: string }>; retired?: true }
/** `others`: every other name that puts this person to work: their own, and the crews they are on besides the one being booked. `all`: that too. */
export type Person = { name: string; others: string[]; all: string[] }
/** For one booking: the people it keeps busy, the job it is for, and how the day is shared. `limit`: repairs a day (null = not a repair). */
export type Shared = { people: Person[]; own: string; crewWork: boolean; limit: number | null; /** Crew work for somebody who only drives (owner rule D4): why it is refused. */ driver?: string | null }

/** A crew answers to its name and to its nicknames. */
const called = (crew: Crew) => [crew.name, ...(crew.nicknames ?? [])].map(assigneeKey)
/** Is this a crew, or somebody on one? */
const onCrew = (crews: Crew[], assignee: string) => { const said = [assigneeKey(assignee), ...crewsIn(assignee).map(assigneeKey)]; return crews.some((crew) => [...called(crew), ...(crew.members ?? []).map((x) => assigneeKey(x.name))].some((key) => said.includes(key))) }
export function peopleIn(crews: Crew[], assignee: string): Person[] {
  const said = [...new Set([assigneeKey(assignee), ...crewsIn(assignee).map(assigneeKey)])]; const booked = crews.filter((crew) => called(crew).some((key) => said.includes(key)))
  const found = new Map<string, string>()
  for (const crew of booked) for (const member of crew.members ?? []) found.set(member.id, member.name)
  // Booked by a person's own name, alone or next to a crew ("Crew 1, Jesus Garcia"): that person, whatever crews they are on.
  for (const crew of crews) for (const member of crew.members ?? []) if (said.includes(assigneeKey(member.name))) found.set(member.id, member.name)
  return [...found].map(([id, name]) => {
    const all = [...new Set([assigneeKey(name), ...crews.filter((crew) => crew.members?.some((member) => member.id === id)).flatMap(called)])]
    return { name: cleanAssignee(name), others: all.filter((key) => key !== assigneeKey(assignee)), all }
  }).filter((person) => person.others.length)
}

/** Drivers do delivery and cleanup, never roofing. The crew app says who has the driver role; an older one says nothing and nobody is refused.
 *  Booked by the driver's own name, or a crew with only drivers on it. A crew that has a roofer too may be booked. */
export function driverIn(crews: Crew[], drivers: Array<{ id: string; name: string }>, assignee: string): string | null {
  const said = [assigneeKey(assignee), ...crewsIn(assignee).map(assigneeKey)]; const ids = new Set(drivers.map((x) => x.id))
  const named = drivers.filter((x) => said.includes(assigneeKey(x.name))).map((x) => x.name)
  const only = crews.filter((crew) => called(crew).some((key) => said.includes(key)) && crew.members?.length && crew.members.every((x) => ids.has(x.id))).flatMap((crew) => crew.members!.map((x) => x.name))
  const who = [...new Set([...named, ...only])]
  return who.length ? `${who.join(', ')}: driver, for delivery and cleanup only, never a roofing crew. Pick a roofing crew.` : null
}

/** The crew app's crews, with the retired ones that still have days booked: those days keep their people busy. */
let known: Crew[] | null = null; let driving: Array<{ id: string; name: string }> = []
export async function crewsNow(env: Env): Promise<Crew[]> {
  const got = await env.CREW!.catalog(); driving = got.roleDrivers ?? []; known = [...got.crews, ...(got.retired ?? []).map((crew) => ({ ...crew, retired: true as const }))]; return known
}
export const CREW_WORK = ['Installation', 'Repair']
/** null = the crew app did not say who is on the crew, so this may not be booked. A visit that is no crew work is then checked with the last
 *  answer it gave: somebody who is on no crew there (a salesperson's appointment) does not wait for the crew app, crew people do. */
export async function sharedOf(env: Env, assignee: string, service: string | null | undefined, own: string | null | undefined, limit?: number): Promise<Shared | null> {
  const crewWork = CREW_WORK.includes(service ?? ''); const shared = { own: own ?? '', crewWork, limit: service === 'Repair' ? limit ?? 1 : null }
  if (!env.CREW || !assignee.trim()) return { ...shared, people: [] }
  try { const crews = await crewsNow(env); return { ...shared, people: peopleIn(crews, assignee), driver: crewWork ? driverIn(crews, driving, assignee) : null } }
  catch (caught) { console.error('crew_people_failed', String(caught).slice(0, 200)); return crewWork || !known || onCrew(known, assignee) ? null : { ...shared, people: [] } }
}
export const PEOPLE_UNREAD = 'The Crew app did not say who is on this crew, so nobody can tell if one of them is already booked. Nothing was saved. Try again in a minute.'

/** Every date a visit touches: one with a start time can run past midnight. */
export const visitDays = (when: { date: string; days: number; time: number | null; minutes: number }) => Array.from({ length: when.time === null ? when.days : Math.floor((when.time + Math.max(1, when.minutes) - 1) / 1440) + 1 }, (_, i) => Temporal.PlainDate.from(when.date).add({ days: i }).toString())
/** Work Orders keeps its holds under the crew's own name. */
const ownName = (crews: Crew[], assignee: string) => { const one = (name: string) => crews.find((crew) => called(crew).includes(assigneeKey(name)))?.name; return one(assignee) ?? crewsIn(assignee).map((name) => one(name) ?? name).join(', ') }
export const HOLDS_UNREAD = 'Work Orders did not say if these days are held for another job. Nothing was saved. Try again in a minute.'
/** A visit needs no approval, so nobody else looks at the days a waiting request holds (TENTATIVE): crew work of another job takes the whole
 *  day of everybody on that crew. Work Orders keeps the holds and says it in words. Only asked for a crew or somebody on one. null = free, or
 *  Work Orders is an older version without holds. No answer = not saved: those days may be promised to somebody. */
export async function heldVisit(env: Env, assignee: string, service: string | null | undefined, own: string | null | undefined, days: string[]): Promise<string | null> {
  if (CREW_WORK.includes(service ?? '') || !env.WORKORDERS?.heldDay || !known || !onCrew(known, assignee)) return null
  try { return (await env.WORKORDERS.heldDay({ crew: ownName(known, assignee), acculynxId: own ?? null, days }))?.held ?? null }
  catch (caught) { console.error('held_day_failed', String(caught).slice(0, 200)); return /does not implement|is not a function/iu.test(String(caught)) ? null : HOLDS_UNREAD }
}
