// A stand-in for the `magpie` command line, for the tests. It answers the
// three commands the plugin runs with the output the real one prints
// (internal/cli/providers_cli.go), and records every call.
//
//   node fake-magpie.mjs <folder> provider refresh <id>
//   node fake-magpie.mjs <folder> provider test <id> <model…>
//   node fake-magpie.mjs <folder> provider models <id> <model… | none>
//
// <folder> holds what the test set up:
//   behaviour.json   how to misbehave: { down, hang, testError, saveError, silent: [ids], unknown: [ids] }
//   failing.json     model ids that don't answer their test
//   picks.json       the provider's picks, as "saved" so far
//   cache/magpie/models/relay/.json   the list it "fetched" (catalog.LivePath)
// and it appends each call to calls.jsonl.
import fs from "node:fs"

const dir = process.argv[2]
const args = process.argv.slice(3)
fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, color: process.env.NO_COLOR ?? "", inherited: process.env.FMK_INHERITED ?? "" }) + "\n")

const read = (f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"))
const st = read("behaviour.json")
const failing = read("failing.json")
const listed = (() => {
  try {
    return read("cache/magpie/models/relay/.json").models.length
  } catch {
    return 0
  }
})()

// out prints and exits, as the command line does
const out = (code, text = "", err = "") => {
  if (text) process.stdout.write(text)
  if (err) process.stderr.write(err)
  process.exit(code)
}

const [verb, what, id, ...rest] = args
if (verb !== "provider") out(2, "", "unknown command " + verb + "\n")
if ((st.unknown ?? []).includes(id)) out(1, "", "provider " + what + ": magpie has no provider " + id + "\n")

if (what === "refresh") {
  if (st.down) out(1, "", "provider refresh: " + id + " is down\n")
  if (st.hang) {
    // never answers: prints nothing, and the interval keeps it alive until killed
    setInterval(() => {}, 1000)
  } else {
    // providers_cli.go: ✓ <n> models from <host>, then showProvider's own lines
    out(0, "  ✓ " + listed + " models from relay.example\n   Relay  relay  custom\n  chat https://relay.example/v1\n")
  }
} else if (what === "test") {
  if (st.testError) out(2, "", "provider test: own-api\n")
  // providers_cli.go, per model:
  //     ✓ <protocol>  <ms> ms · <model>
  //     ✗ <protocol>  <model> · <status> · <reason>        (exit 1 when any failed)
  let text = ""
  let anyBad = false
  for (const x of rest) {
    if ((st.silent ?? []).includes(x)) continue // its line never came
    if (failing.includes(x)) {
      text += "  ✗ openai     " + x + " · 503 · no available channel\n"
      anyBad = true
    } else {
      text += "  ✓ openai     410 ms · " + x + "\n"
    }
  }
  out(anyBad ? 1 : 0, text)
} else if (what === "models") {
  if (st.saveError) out(1, "", "provider models: nope\n")
  const picks = rest[0] === "none" ? [] : rest
  fs.writeFileSync(dir + "/picks.json", JSON.stringify({ picks }))
  out(0, "✓ exposed models replaced\n")
} else {
  out(0, "", "the fake magpie knows not: " + what + "\n")
}
