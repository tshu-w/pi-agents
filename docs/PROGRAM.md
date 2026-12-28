# Pi Agents program specification

A Program is JavaScript that calls tools and Agents. Agents are defined in [SPEC.md](SPEC.md).

The `program` tool replaces Pi's `codemode` tool and keeps its script API, tool list, result format, and truncation. This document describes what Programs add.

## 1. Semantic model

An Agent runs a **Program** with the `program` tool. That Agent is the Program's **caller**. The Program can call the caller's tools and create Agents.

A Program runs in the **foreground** or the **background**. In the foreground, the tool call returns the Program's result. In the background, the tool call returns the Program's ID, and the caller gets the result in a notification. Except with `pi -p`, a foreground `run` that has not ended after 120 seconds moves to the background: the tool call returns the Program's ID, and the Program keeps running as a background Program.

A Program is shown by its short ID: the shortest prefix of its ID, at least 8 characters, that none of the caller's other Programs' IDs starts with. A target is an ID or a unique ID prefix.

Agents created with `agent()` belong to the Program. The Program receives their results from `send()` without `wait` or notifications, and only the Program can interrupt them. Each of these Agents and the Agents under it see only one another, and no other Agent sees them. The user sees them in the task panel and `/tasks`, and can message or interrupt them in the viewer; interrupting an input makes its `send()` throw. When the Program ends, their unfinished inputs end as `failed`, and the Agents go offline permanently from the bottom up.

A Program is `running` until it ends in one of three ways:

- `succeeded`: it returned.
- `failed`: it threw an error, timed out, or its caller went offline.
- `cancelled`: its caller stopped it, or the user did with Esc.

A cancelled Program's result ends with `Cancelled by its owner.` or `Cancelled by the user.` in place of codemode's `Script aborted:` line; one stopped because its caller went offline ends with `Interrupted because you went offline.`

## 2. Operations

- `run` runs a Program in the foreground or background, with an optional timeout.
- `wait` waits for background Programs to end.
- `list` lists the caller's background Programs.
- `stop` stops a running Program.

When a background Program ends, the caller gets a notification with the result, unless it stopped the Program. `wait` ends as in [SPEC.md §5](SPEC.md#5-results-and-notifications).

## 3. Program API

`tools` holds the caller's tools, except `program`; which tools the caller can use is checked at each call. If a Program fails or is stopped, the error or stop reason follows its output. Its `store()` writes are kept only if it completes.

A Program also creates idle Agents with `agent()`, typed in the Agent API (§6). Options work like `agent` `spawn`; an omitted name is generated, unique within the Program. `send()` sends a message and returns its result. `interrupt()` works like `agent` `interrupt`. The Agent gets its tools as if the caller had spawned it.

A result is the Agent's answer. If the input fails or is cancelled, the result throws an Error. A write returns `undefined` once accepted.

With `schema`, the Agent must call `submit_result` with a value that matches the schema, and the result is that value. If it does not, even after one reminder, the input fails.

With `timeout`, an input that has not ended within that many seconds of `send()`, including time queued for a slot, is stopped and fails; the Agent's queued inputs are unaffected. The result throws a timeout Error, and the call shows as `error`.

`send()` throws if `schema` or `timeout` is used without `followUp`.

## 4. Lifecycle

When a Program ends, it cancels its unfinished tool calls and ends its Agents' unfinished inputs as `failed`, and waits for its Agents to go offline. It returns its result after cleanup. Work not stopped within the cleanup timeout is abandoned and may keep running; the Program's result and `stop` report it as an error, and the Program's state is unchanged.

When the caller goes offline or its process exits, its running Programs stop and fail. They are reported in one notification delivered as a write when the caller is loaded again. Programs that ended before shutdown with their notification held by `wait` keep their original result in that report.

## 5. Limits

A Program's Agents and the Agents under them count toward the caller's tree: they share its slots and `maxOutstanding` limit, as in [SPEC.md §4](SPEC.md#4-visibility-and-limits). At `maxOutstanding`, `send()` throws.

An owned caller gives up its slot while a foreground Program runs or while it waits for background Programs, and takes one again before continuing.

## 6. Model-facing tool

### `program`

#### `description`

Run JavaScript that composes tool calls and Agents; only its output and return value reach the caller. `run` runs a Program in the foreground, or in the background with `background`; `wait` waits for background Programs to end; `list` lists background Programs; `stop` stops a running Program. When a background Program ends, the caller receives a notification with the result.

Program code is the body of an async function. It calls the caller's tools through `tools.*`, which excludes `program`, and creates Agents through `agent()`. These Agents belong to the Program, are isolated from other Agents, and go offline when it ends.

`program` replaces the `codemode` tool; wherever `codemode` is mentioned, use `program`.

[the `codemode` script API and globals, including `models`]

Agent API:
```ts
type JsonSchema = boolean | Record<string, unknown>;
interface AgentOptions {
  /** Default: generated, unique within the Program. */
  name?: string;
  /** Default: the caller's cwd. */
  cwd?: string;
  /** `fresh` starts without the caller's conversation; `fork` snapshots it. Default: `fresh`. */
  context?: "fresh" | "fork";
  /** provider/modelId. Default: the caller's model. */
  model?: string;
  /** Default: the caller's level. */
  thinkingLevel?: string;
}
interface SendOptions {
  /** Default: `followUp`. */
  deliverAs?: "followUp" | "steer" | "write";
  /** `followUp` only. The Agent must submit a value matching it. */
  schema?: JsonSchema;
  /** `followUp` only. Seconds before the input fails. Default: none. */
  timeout?: number;
}
interface AgentHandle {
  readonly id: string;
  readonly name: string;
  /** Resolves with the answer, or with the submitted value when `schema` is set; a write resolves with `undefined` once accepted. Throws if the input fails, is cancelled, or times out. */
  send(message: string, options?: SendOptions): Promise<unknown>;
  /** Interrupts the Agent's current turn and queued inputs; the Agent stays usable. */
  interrupt(): Promise<void>;
}

/** Creates an idle Agent that belongs to the Program. */
declare function agent(options?: AgentOptions): AgentHandle;
```

[before Pi 1.9.0, the tool list, as set by `codemode.mode`]

From Pi 1.9.0, Pi lists the tools scripts can call in the `codemode` system prompt section, which only its own `codemode` writes. While `program` is active, pi-agents writes the same list, as Pi would for `codemode` and `codemode.mode`, as the `program` section of each Agent's own prompt; the description refers to it as the `codemode` section.

#### `promptSnippet`

Run JavaScript that composes tool calls and Agents

#### `promptGuidelines`

- Use `program(action='run', code=...)` to call tools or Agents several times without a model turn between the calls, for example to read many files, filter large tool output, fan out Agents, or loop until a condition holds.
- In `program` scripts, use `Promise.allSettled` for independent calls. Return only what the caller needs; use `text()` for progress worth reading.
- Use `background=true` for long Programs, and `program(action='wait', ...)` only when your next step or answer depends on their results.

#### `parameters`

- `action`: Operation and applicable parameters: `run(code, background?, timeout?)`, `wait(target?, timeout?)`, `list(limit?, offset?)`, or `stop(target)`.
- `code`: JavaScript async-function body for `run`.
- `background`: Whether `run` returns the Program ID at once (default: false).
- `timeout`: Maximum seconds. For `run` (default: none), expiry stops the Program. For `wait` (default: 300, min: 10, max: 3600), expiry does not stop Programs.
- `target`: Program ID or unique ID prefix for `wait` or `stop`. `wait` also accepts an array. When omitted for `wait`, selects running Programs.
- `limit`: Maximum Programs returned by `list` (default: 20, max: 200).
- `offset`: Number of Programs to skip for `list` (default: 0).

#### Results

In these formats, `<id>` is the Program's short ID.

`run` in the foreground returns the Program result, as an error if the Program failed or was cancelled. A Program result lists its `send()` calls with its tool calls, and names the calls still running when the script returned, which were cancelled.

`run` in the background:

```text
Program <id> started.
```

`run` that moved to the background:

```text
Program <id> moved to the background.
```

`wait` returns as `agent` `wait` does ([SPEC.md §6](SPEC.md#results)), naming the Programs still running:

```text
All awaited Programs have ended.
Wait timed out. Still running: <id>, ...
Wait interrupted by a new message. Still running: <id>, ...
Nothing to wait for.
```

`list` returns one entry per background Program, newest first:

```text
<id>  <state>
```

When more entries remain:

```text
[N more results. Use offset=X to continue.]
```

When no background Programs are at `offset`, as when there are none:

```text
No Programs.
```

Details:

```text
{ total, programs: [{ id, state }] }
```

`programs` is the current page; `total` counts all background Programs.

`stop`:

```text
Program <id> stopped.
Program <id> has already ended.
```

When some of the Program's work does not stop within the timeout, `stop` fails with the following; only restarting Pi stops it.

```text
Program <id> did not stop within the timeout and may still be running.
```

and the Program's result ends with:

```text
Cleanup error: some of the Program's work did not stop within the timeout and may still be running.
```

#### Errors

Invalid calls fail with an error. Errors that need a follow-up say what to do:

```text
No Program matches "<target>". Use `list` to find Programs.
```

```text
"<target>" matches several Programs: <id>, ... Retry with a longer ID prefix.
```

#### Truncation

A notification's result beyond Pi's output limits is truncated as in [SPEC.md §6](SPEC.md#truncation) and keeps its closing tag.

#### Messages

A notification to the caller, followed by the result's images:

```text
<program-result id="<id>" status="<outcome>">
<result>
</program-result>
```

## 7. Human interface

The task panel ([SPEC.md §7](SPEC.md#task-panel)) lists running background Programs. `/tasks` opens a background Program in the task viewer ([SPEC.md §7](SPEC.md#task-viewer)).

`/program <path> [args]` runs the script in a file as a foreground Program of the current Agent, with the text after the path as the global `args`. Like a `!` command, it and its result join the context without starting a turn. With `pi -p`, the result is printed, and Pi exits with status 1 if the run fails.

## 8. Configuration

- **Enabling `program`**: inactive by default, like `codemode`. Enable it with `"defaultTools": ["+program"]` or `--tools`. `/program` does not require it.
- **MCP integration**: MCP treats `program` as `codemode`. It activates `program` when its servers need a script tool and neither is active (unless `autoEnableCodemode` is false), and a Program waits for the MCP servers its code names.
- **Dual activation**: when both `program` and `codemode` are active, Pi warns once per Session.
- **Tool list mode**: `codemode.mode` controls how the tool list is presented, as for `codemode`. `--program-only` activates `program` and uses `only` for the process, including its owned Agents.
