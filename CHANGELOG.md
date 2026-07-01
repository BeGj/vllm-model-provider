# Change Log

All notable changes to the "vllm-model-provider" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

- Initial release.
- Register a vLLM language model chat provider that auto-discovers models from the server's
  `/v1/models` endpoint.
- Stream chat responses and tool calls via `/v1/chat/completions` for use in agent mode.
- Configure the server **Base URL** and **API Key** through VS Code's native provider
  configuration UI (declarative `configuration` schema; API key stored as a secret).