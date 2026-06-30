# vLLM Model Provider

Adds your team's [vLLM](https://docs.vllm.ai/) server as a model provider in VS Code, so its
models show up in the Copilot Chat model picker and agent mode alongside any others you have
configured.

vLLM exposes an OpenAI-compatible API, so this extension talks to your server's
`/v1/models` and `/v1/chat/completions` endpoints.

## Requirements

- VS Code `1.125` or newer.
- A reachable vLLM server (OpenAI-compatible API) and an API key for it.

## Setup

1. Set the **`vllm.baseUrl`** setting to your server's base URL, including the `/v1` suffix —
   for example `https://vllm.internal.example.com/v1`.
2. Run **vLLM: Set API Key** from the Command Palette and paste your API key. It is stored in
   VS Code's [SecretStorage](https://code.visualstudio.com/api/references/vscode-api#SecretStorage),
   not in settings.
3. Open the Copilot Chat model picker, choose **Manage Models**, and pick the **vLLM** vendor.
   The models reported by your server's `/v1/models` endpoint will appear there.

To change or clear the key later, run **vLLM: Set API Key** again (submit an empty value to
clear it). The same command is wired as the provider's "manage" action in the model picker.

## Features

- Auto-discovers every model your vLLM server reports — no per-model configuration.
- Streams responses, including **tool calls**, so models work in Copilot agent mode.
- Uses each model's reported `max_model_len` as its context window when available.

## Extension Settings

- `vllm.baseUrl`: Base URL of the vLLM (OpenAI-compatible) server, including the `/v1` suffix.

## Known Issues

- Image input is not supported; the provider advertises text + tool-calling capabilities only.
- Token counts are estimated (~4 characters per token), since vLLM has no token-count endpoint.
