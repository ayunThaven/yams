export const unavailable = 'Nouvelles parties temporairement indisponibles. Les parties en cours peuvent se terminer.'
let enabled = false
let generation = 0
let admissions = 0
let handlers = 0

export function setAdmissions(value: boolean) {
  if (enabled !== value) generation++
  enabled = value
}

export function admissionTicket() {
  const epoch = generation
  return () => enabled && epoch === generation
}

export function roomActivity() { return { admissions, handlers } }

export async function trackRoom<T>(admission: boolean, work: () => Promise<T>) {
  handlers++
  if (admission) admissions++
  try { return await work() }
  finally {
    handlers--
    if (admission) admissions--
  }
}
