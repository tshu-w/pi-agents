# pi-agents

pi-agents is a multi-agent runtime for [Pi](https://pi.dev). Hand work to Agents that run in the background, persist past your terminal, and report back.

It includes a personal agent that delegates and stays free to talk.

- **Async agents**: Agents run in parallel and report back when done.
- **Persistent agents**: Agents keep running after the terminal closes. Check on and attach to them from the workbench.
- **Inter-agent messaging**: Agents message each other, including across Pi instances, and read each other's conversations.
- **Dynamic workflows**: Programs extend Pi's [codemode](https://pi.dev/docs/latest/codemode). The model writes JavaScript that calls tools and Agents to split long tasks recursively.

## Install

```sh
npm install -g @tshu-w/pi-agents
pi install "$(npm root -g)/@tshu-w/pi-agents"
```

pi-agents requires Pi 1.2.0 or later. Enable `program`, which replaces Pi's `codemode`, with `{ "defaultTools": ["+program"] }` in `settings.json`.

To use only the extension, without the workbench, run `pi install npm:@tshu-w/pi-agents`.

## Quick start

```sh
pd main      # talk to your personal agent
pd agents    # open the workbench showing all Agents, grouped by what they need from you
```

Ask it in plain words, such as "review each package in the background". It starts Agents for the work and passes their results back to you.

| Key or command | Does |
|---|---|
| `Ctrl+Z`, `/detach` | Leaves the Agent running and returns to the shell |
| `pd attach <session>` | Attaches to an Agent, starting it if needed |
| `/tasks` | Opens an Agent or background Program to watch or talk to it |

Plain `pd` starts Pi as an Agent that can delegate the same way. Set limits, the extensions that child Agents load, and `messageUser`, whether the main Agent speaks to the user only through `message_user`, under `"pi-agents"` in `settings.json`. See [SPEC §8](docs/SPEC.md#8-configuration).

## Pi Roam

`roam/` is a Pi Roam plugin, `tshuw.agents`, with the `agent` tool on Roam sessions: owned Agents are the session's
subagents, root Agents are other sessions. It shares `core/` with the Pi extension. See [docs/roam/roam.md](docs/roam/roam.md)
and [docs/roam/disown.md](docs/roam/disown.md). Its tests run in a source checkout, on Node 26.15.1 or later:
`npm run link:roam`, then `npm run test:roam`.

## Limitations

- An Agent can be open in only one Pi instance at a time; quit the other or `pd attach` to it.

## Evaluation

On [BrowseComp](https://arxiv.org/abs/2504.12516) and [ProgramBench](https://programbench.com/), pi-agents improved most models we tested by up to 10 points. Its dynamic workflows can also cut token usage by 20% or more.

## Docs

- [SPEC.md](docs/SPEC.md): Agents, messages, and limits
- [HOSTS.md](docs/HOSTS.md): persistent Agents, `pd` commands, and the workbench
- [PROGRAM.md](docs/PROGRAM.md): Programs and their API

## License

[AGPL-3.0](LICENSE)
