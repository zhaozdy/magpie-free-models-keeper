// A stand-in for the `magpie` command line, for the tests. It answers the
// commands the plugin runs with the output the real one prints (internal/cli
// providers_cli.go), and records every call.
//
//   node fake-magpie.mjs <folder> provider refresh <id>
//   node fake-magpie.mjs <folder> provider models <id> free | none | <model…>
//   node fake-magpie.mjs <folder> provider test <id> <model…>
//   node fake-magpie.mjs <folder> models
//
// <folder> holds what the test set up:
//   behaviour.json   how to misbehave: { down, hang, testError, saveError, silent: [ids],
//                                     unknown: [ids], failModels: [ids] }
//   free.json        the ids magpie "judges free" for the provider (Free only)
//   picks.json       the provider's picks, as "saved" so far (mode: free | picks | all)
// and it appends each call to calls.jsonl.
//
// "Free only" is magpie's own judgement in the real world; here it is the
// list the test gives in free.json. `models` prints what the provider
// exposes now: under Free only the free ones, else its picks (all of them
// under "all", none under "none").
import fs from "node:fs"

const dir = process.argv[2]
const args = process.argv.slice(3)
fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, color: process.env.NO_COLOR ?? "", inherited: process.env.FMK_INHERITED ?? "" }) + "\n")

const read = (f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"))
const st = read("behaviour.json")
const free = read("free.json")
const state = read("picks.json")
const save = () => fs.writeFileSync(dir + "/picks.json", JSON.stringify(state))

const out = (code, text = "", err = "") => {
  if (text) process.stdout.write(text)
  if (err) process.stderr.write(err)
  process.exit(code)
}

const [verb, what, id, ...rest] = args
if (verb !== "provider" && verb !== "models" && verb !== "model") out(2, "", "unknown command " + verb + "\n")
if (verb === "provider" && (st.unknown ?? []).includes(id)) out(1, "", "provider " + what + ": magpie has no provider " + id + "\n")

if (verb === "model") {
  // model_api_cli.go: `magpie model apis <id>` prints every model the provider
  // has available, "<id>/<model>  <api>" a line, then the note about the APIs.
  // With no models at all it prints a muted line and exits 0.
  const all = read("all.json")
  if (what !== "apis") out(0, "", "the fake magpie knows not: model " + what + "\n")
  if (st.noApis) out(2, "", "unknown command model\n")
  if (st.noModels) out(0, "  " + id + " lists no models yet · magpie provider models " + id + "\n")
  if (all.length === 0) out(0, "  " + id + " lists no models yet · magpie provider models " + id + "\n")
  if (st.multiApi) out(0, all.map((m) => id + "/" + m + "  auto\n").join(""))
  out(
    0,
    all.map((m) => id + "/" + m + "  auto\n").join("") +
      "  " + id + " has one API only, so each model is asked on it\n",
  )
} else if (verb === "models") {
  // one model a line as provider/model, as `magpie models` prints them
  let ms
  if (state.mode === "free") ms = free
  else if (state.mode === "none") ms = []
  else if (state.mode === "all") ms = read("all.json")
  else ms = state.picks
  out(0, ms.map((m) => "relay/" + m + "\n").join(""))
} else if (what === "refresh") {
  if (st.down) out(1, "", "provider refresh: " + id + " is down\n")
  if (st.hang) {
    // never answers: prints nothing, and the interval keeps it alive until killed
    setInterval(() => {}, 1000)
  } else {
    // providers_cli.go: ✓ <n> models from <host>, then showProvider's own lines
    out(0, "  ✓ " + read("all.json").length + " models from relay.example\n   Relay  relay  custom\n  chat https://relay.example/v1\n")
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
    if ((st.failModels ?? []).includes(x)) {
      text += "  ✗ chat       " + x + " · no answer in 20s\n"
      anyBad = true
    } else {
      text += "  ✓ chat       410 ms · " + x + "\n"
    }
  }
  out(anyBad ? 1 : 0, text)
} else if (what === "models") {
  if (st.saveError) out(1, "", "provider models: nope\n")
  if (rest[0] === "free") {
    state.mode = "free"
    save()
    out(0, "✓ Free only\n")
  } else if (rest[0] === "none") {
    state.mode = "none"
    state.picks = []
    save()
    out(0, "✓ exposed models replaced\n")
  } else if (rest[0] === "all") {
    state.mode = "all"
    state.picks = []
    save()
    out(0, "✓ the vendor's list again\n")
  } else {
    state.mode = "picks"
    state.picks = rest
    save()
    out(0, "✓ exposed models replaced\n")
  }
} else {
  out(0, "", "the fake magpie knows not: " + what + "\n")
}
