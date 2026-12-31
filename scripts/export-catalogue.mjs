// Run against the trusted local frontend checkout. No browser state or accounts are read.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? '../GenX-Thread-frontend', 'src')
const read = file => import(pathToFileURL(resolve(root, file)).href)
const [{ catalogue }, { defaultCategories }, { eventsOn }] = await Promise.all([
  read('catalogue.js'), read('tyreProfile.js'), read('seasons/calendar.js'),
])
const groups = defaultCategories()
const products = catalogue.map(({ groupLabel, ...p }) => ({
  ...p, specSource: p.season ? p.source : '', published: true,
}))
const calendar = {}
const dayMs = 86400000
for (let t = Date.UTC(2026,0,1); t < Date.UTC(2036,0,1); t += dayMs) {
  const day = new Date(t).toISOString().slice(0,10)
  const events = eventsOn(day).map(({ id, name, theme, design, messages }) =>
    ({ id, name, theme, design, messages }))
  if (events.length) calendar[day] = events
}
process.stdout.write(JSON.stringify({ groups, products, calendar }))
