import * as vscode from 'vscode';
import OpenAI from 'openai';
import type {
	ChatCompletionMessageParam,
	ChatCompletionTool,
	ChatCompletionToolChoiceOption,
} from 'openai/resources/chat/completions';

/** The vendor id declared in package.json `contributes.languageModelChatProviders`. */
export const VENDOR = 'vllm';

/**
 * Resolved provider configuration. Values are entered by the user via the native
 * configuration UI that VS Code renders from the `configuration` schema declared in
 * package.json (the `apiKey` field is stored as a secret).
 */
interface VllmConfig {
	baseUrl: string;
	apiKey: string;
}

/**
 * VS Code 1.125's `@types/vscode` does not yet declare the `configuration` field that the
 * runtime passes to `provideLanguageModelChatInformation` (it lives in the proposed
 * `chatProvider` d.ts, but the value is delivered on stable). Read it via this shape.
 */
type ConfiguredOptions = vscode.PrepareLanguageModelChatModelOptions & {
	readonly configuration?: { readonly [key: string]: unknown };
};

function readConfig(options: vscode.PrepareLanguageModelChatModelOptions): VllmConfig {
	const raw = (options as ConfiguredOptions).configuration ?? {};
	const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim().replace(/\/+$/, '') : '';
	const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey : '';
	return { baseUrl, apiKey };
}

export class VllmChatModelProvider implements vscode.LanguageModelChatProvider {
	// The response callback does not receive the provider configuration, so we cache the
	// values from the most recent information call. VS Code always resolves model
	// information (populating the picker) before a model can be selected and used.
	private config: VllmConfig = { baseUrl: '', apiKey: '' };

	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		_token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelChatInformation[]> {
		const config = readConfig(options);
		this.config = config;

		if (!config.baseUrl || !config.apiKey) {
			// Not configured yet — VS Code shows its configuration UI. Nothing to report.
			return [];
		}

		const client = new OpenAI({ baseURL: config.baseUrl, apiKey: config.apiKey });

		let models;
		try {
			const page = await client.models.list();
			models = page.data;
		} catch (err) {
			// Never surface UI in silent mode (e.g. background resolution).
			if (!options.silent) {
				const message = err instanceof Error ? err.message : String(err);
				vscode.window.showErrorMessage(`Failed to fetch vLLM models: ${message}`);
			}
			return [];
		}

		return models.map((model) => this.toModelInformation(model));
	}

	private toModelInformation(model: OpenAI.Models.Model): vscode.LanguageModelChatInformation {
		// vLLM returns `max_model_len` on each model; the OpenAI SDK type does not
		// declare it, so read it defensively.
		const contextWindow = (model as { max_model_len?: number }).max_model_len ?? 128_000;
		const maxOutputTokens = Math.min(8_192, contextWindow);

		return {
			id: model.id,
			name: model.id,
			family: 'vllm',
			version: '1.0.0',
			maxInputTokens: contextWindow,
			maxOutputTokens,
			capabilities: {
				toolCalling: true,
			},
		};
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		const { baseUrl, apiKey } = this.config;
		if (!baseUrl || !apiKey) {
			throw new Error('vLLM is not configured. Configure the provider from the model picker first.');
		}
		const client = new OpenAI({ baseURL: baseUrl, apiKey });

		const tools = convertTools(options.tools);

		const controller = new AbortController();
		const cancelSub = token.onCancellationRequested(() => controller.abort());

		try {
			const stream = await client.chat.completions.create(
				{
					model: model.id,
					messages: convertMessages(messages),
					stream: true,
					max_tokens: model.maxOutputTokens,
					...(tools.length > 0
						? { tools, tool_choice: toolChoice(options.toolMode) }
						: {}),
				},
				{ signal: controller.signal },
			);

			// Accumulate streamed tool-call deltas, keyed by their index.
			const toolCalls = new Map<number, { id: string; name: string; args: string }>();

			for await (const chunk of stream) {
				if (token.isCancellationRequested) {
					break;
				}
				const delta = chunk.choices[0]?.delta;
				if (!delta) {
					continue;
				}

				if (delta.content) {
					progress.report(new vscode.LanguageModelTextPart(delta.content));
				}

				for (const tc of delta.tool_calls ?? []) {
					const current = toolCalls.get(tc.index) ?? { id: '', name: '', args: '' };
					if (tc.id) {
						current.id = tc.id;
					}
					if (tc.function?.name) {
						current.name = tc.function.name;
					}
					if (tc.function?.arguments) {
						current.args += tc.function.arguments;
					}
					toolCalls.set(tc.index, current);
				}
			}

			for (const call of toolCalls.values()) {
				let input: object = {};
				if (call.args) {
					try {
						input = JSON.parse(call.args);
					} catch {
						// Leave input as an empty object if the model emitted invalid JSON.
					}
				}
				progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, input));
			}
		} catch (err) {
			// A cancellation-triggered abort is expected; don't surface it as an error.
			if (token.isCancellationRequested) {
				return;
			}
			throw err;
		} finally {
			cancelSub.dispose();
		}
	}

	async provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken,
	): Promise<number> {
		const str = typeof text === 'string' ? text : messageToText(text);
		// Rough heuristic (~4 chars/token); vLLM has no token-count endpoint.
		return Math.ceil(str.length / 4);
	}
}

/** Extracts the concatenated plain text of a request message. */
function messageToText(message: vscode.LanguageModelChatRequestMessage): string {
	return message.content
		.filter((part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart)
		.map((part) => part.value)
		.join('');
}

/**
 * Converts VS Code request messages into OpenAI chat-completion messages.
 * Tool-result parts are emitted as separate `role: 'tool'` messages so they
 * satisfy the OpenAI schema.
 */
function convertMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
): ChatCompletionMessageParam[] {
	const result: ChatCompletionMessageParam[] = [];

	for (const message of messages) {
		const textParts: string[] = [];
		const toolCalls: NonNullable<
			OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam['tool_calls']
		> = [];
		const toolResults: ChatCompletionMessageParam[] = [];

		for (const part of message.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				textParts.push(part.value);
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				toolCalls.push({
					id: part.callId,
					type: 'function',
					function: {
						name: part.name,
						arguments: JSON.stringify(part.input ?? {}),
					},
				});
			} else if (part instanceof vscode.LanguageModelToolResultPart) {
				toolResults.push({
					role: 'tool',
					tool_call_id: part.callId,
					content: toolResultText(part),
				});
			}
		}

		if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
			result.push({
				role: 'assistant',
				content: textParts.join('') || null,
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			});
		} else {
			// Tool results must precede the related user text in the request order.
			result.push(...toolResults);
			if (textParts.length > 0) {
				result.push({ role: 'user', content: textParts.join('') });
			}
		}
	}

	return result;
}

/** Flattens a tool-result part's content into plain text. */
function toolResultText(part: vscode.LanguageModelToolResultPart): string {
	return part.content
		.map((entry) => {
			if (entry instanceof vscode.LanguageModelTextPart) {
				return entry.value;
			}
			try {
				return JSON.stringify(entry);
			} catch {
				return String(entry);
			}
		})
		.join('');
}

/** Maps VS Code tool declarations into OpenAI tool definitions. */
function convertTools(tools: readonly vscode.LanguageModelChatTool[] | undefined): ChatCompletionTool[] {
	if (!tools) {
		return [];
	}
	return tools.map((tool) => ({
		type: 'function',
		function: {
			name: tool.name,
			description: tool.description,
			...(tool.inputSchema ? { parameters: tool.inputSchema as Record<string, unknown> } : {}),
		},
	}));
}

function toolChoice(mode: vscode.LanguageModelChatToolMode): ChatCompletionToolChoiceOption {
	return mode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto';
}
