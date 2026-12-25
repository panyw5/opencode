export * as ConfigPermission from "./permission"
import { Schema, SchemaGetter } from "effect"

export const Action = Schema.Literals(["ask", "allow", "deny"]).annotate({ identifier: "PermissionActionConfig" })
export type Action = Schema.Schema.Type<typeof Action>

export const Object = Schema.Record(Schema.String, Action).annotate({ identifier: "PermissionObjectConfig" })
export type Object = Schema.Schema.Type<typeof Object>

export const Rule = Schema.Union([Action, Object]).annotate({ identifier: "PermissionRuleConfig" })
export type Rule = Schema.Schema.Type<typeof Rule>

// Known permission keys get explicit types in the Effect schema for generated
// docs/types. Runtime config parsing uses Effect's `propertyOrder: "original"`
// parse option so user key order is preserved for permission precedence.
const InputObject = Schema.StructWithRest(
  Schema.Struct({
    read: Schema.optional(Rule),
    edit: Schema.optional(Rule),
    glob: Schema.optional(Rule),
    grep: Schema.optional(Rule),
    list: Schema.optional(Rule),
    bash: Schema.optional(Rule),
    task: Schema.optional(Rule),
    session_launch: Schema.optional(Rule),
    external_consult_write: Schema.optional(Rule),
    external_consult_operation: Schema.optional(Rule),
    external_directory: Schema.optional(Rule),
    todowrite: Schema.optional(Action),
    project_task_create: Schema.optional(Action),
    project_task_list: Schema.optional(Action),
    project_task_get: Schema.optional(Action),
    project_task_mount: Schema.optional(Action),
    project_task_update: Schema.optional(Action),
    scheduled_task_create: Schema.optional(Action),
    scheduled_task_list: Schema.optional(Action),
    scheduled_task_get: Schema.optional(Action),
    scheduled_task_update: Schema.optional(Action),
    scheduled_task_delete: Schema.optional(Action),
    scheduled_task_run_now: Schema.optional(Action),
    scheduled_task_runs: Schema.optional(Action),
    question: Schema.optional(Action),
    im_list: Schema.optional(Action),
    im_read: Schema.optional(Action),
    im_send: Schema.optional(Action),
    im_watch: Schema.optional(Action),
    webfetch: Schema.optional(Action),
    websearch: Schema.optional(Action),
    generate_image: Schema.optional(Action),
    codex_consult: Schema.optional(Action),
    claude_consult: Schema.optional(Action),
    grok_consult: Schema.optional(Action),
    dsh_consult: Schema.optional(Action),
    pi_consult: Schema.optional(Action),
    cline_consult: Schema.optional(Action),
    droid_consult: Schema.optional(Action),
    qoder_consult: Schema.optional(Action),
    antigravity_consult: Schema.optional(Action),
    devin_consult: Schema.optional(Action),
    kiro_consult: Schema.optional(Action),
    vibe_consult: Schema.optional(Action),
    codebuddy_consult: Schema.optional(Action),
    copilot_consult: Schema.optional(Action),
    gpt_pro_consult: Schema.optional(Action),
    repo_clone: Schema.optional(Rule),
    repo_overview: Schema.optional(Rule),
    lsp: Schema.optional(Rule),
    doom_loop: Schema.optional(Action),
    skill: Schema.optional(Rule),
  }),
  [Schema.Record(Schema.String, Rule)],
)

// Input the user writes in config: either a single Action (shorthand for "*")
// or an object of per-target rules.
const InputSchema = Schema.Union([Action, InputObject])

// Normalise the Action shorthand into `{ "*": action }`. Object inputs pass
// through untouched.
const normalizeInput = (input: Schema.Schema.Type<typeof InputSchema>): Schema.Schema.Type<typeof InputObject> =>
  typeof input === "string" ? { "*": input } : input

export const Info = InputSchema.pipe(
  Schema.decodeTo(InputObject, {
    decode: SchemaGetter.transform(normalizeInput),
    // Not perfectly invertible (we lose whether the user originally typed an
    // Action shorthand), but the object form is always a valid representation
    // of the same rules.
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
).annotate({ identifier: "PermissionConfig" })
type _Info = Schema.Schema.Type<typeof InputObject>
export type Info = { -readonly [K in keyof _Info]: _Info[K] }
