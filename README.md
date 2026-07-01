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

1. Open the Copilot Chat model picker, choose **Manage Models**, and pick the **vLLM** vendor.
2. VS Code shows a configuration form for the provider. Enter:
   - **Base URL** — your server's base URL including the `/v1` suffix, e.g.
     `https://vllm.internal.example.com/v1`.
   - **API Key** — your key. It is stored securely as a secret (not in settings).
3. The models reported by your server's `/v1/models` endpoint appear in the picker.

To change these later, reopen **Manage Models** and edit the vLLM provider's configuration.

## Features

- Auto-discovers every model your vLLM server reports — no per-model configuration.
- Streams responses, including **tool calls**, so models work in Copilot agent mode.
- Uses each model's reported `max_model_len` as its context window when available.

## Configuration

The provider's **Base URL** and **API Key** are configured through VS Code's native model
provider UI (via **Manage Models**), declared by the `configuration` schema in the extension's
`languageModelChatProviders` contribution. The API key is stored as a secret.

## Known Issues

- Image input is not supported; the provider advertises text + tool-calling capabilities only.
- Token counts are estimated (~4 characters per token), since vLLM has no token-count endpoint.
