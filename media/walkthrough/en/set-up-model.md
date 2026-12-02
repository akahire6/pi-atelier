# Set up a model

Pi talks to any OpenAI-compatible server. For a local model, start one of these first:

| Server    | Example                                                        | Usual address            |
| --------- | -------------------------------------------------------------- | ------------------------ |
| llama.cpp | `llama-server -m ./model.gguf --jinja -c 32768 --port 8080`    | `http://127.0.0.1:8080`  |
| Ollama    | `ollama serve`, then `ollama pull <model>`                     | `http://127.0.0.1:11434` |
| LM Studio | start the local server in the Developer tab                    | `http://127.0.0.1:1234`  |
| vLLM      | `vllm serve <model> --enable-auto-tool-choice ...`             | `http://127.0.0.1:8000`  |

`--jinja` lets llama.cpp use the model's chat template, which tool calls need.

Then click **Detect Local Servers**. Pi Atelier checks `127.0.0.1` on ports 8080, 9931, 11434, 1234 and 8000, the
servers already in your `models.json`, and any endpoint you list in `piAtelier.local.endpoints` (an SSH tunnel or
a GPU machine on your network, for example). It recognizes the server from its responses and reads the context
length, vision support and thinking options.

Choose **Add…** next to a server, pick its models, and review the diff of `~/.pi/agent/models.json`. Nothing is
written until you save it, and the Pi CLI sees the same models afterwards.

**Small context windows.** With a context window below about 56K tokens, Pi's default compaction settings keep
more history than fits, so compaction runs again and again. The Models tab proposes a per-model override; you
review it as a diff before it is written to Pi's `settings.json`.

**Test** checks that the server answers; **Deep check** sends two short requests and reports time to first
token, tokens per second and whether tool calls work.
