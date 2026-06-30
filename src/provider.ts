import * as vscode from 'vscode';
import OpenAI from 'openai';
import type {
	ChatCompletionMessageParam,
	ChatCompletionTool,
	ChatCompletionToolChoiceOption,
} from 'openai/resources/chat/completions';

/** Key under which the vLLM API key is stored in VS Code SecretStorage. */
export const SECRET_KEY = 'vllm-model-provider.apiKey';

/** The vendor id declared in package.json `contributes.languageModelChatProviders`. */
export const VENDOR = 'vllm';

/** Reads the configured base URL, trimming any trailing slash. Empty string if unset. */
function getBaseUrl(): string {
	const raw = vscode.workspace.getConfiguration('vllm').get<string>('baseUrl', '');
	return raw.trim().replace(/\/+$/, '');
}

/**
 * Prompts the user for their vLLM API key and stores it in SecretStorage.
 * Submitting an empty value clears the stored key. Returns the new key, or
 * `undefined` if the user cancelled or cleared it.
 */
export async function setApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
	const value = await vscode.window.showInputBox({
		title: 'vLLM API Key',
		prompt: 'Enter your vLLM API key. Submit an empty value to clear it.',
		password: true,
		ignoreFocusOut: true,
	});

	// Cancelled.
	if (value === undefined) {
		return undefined;
	}

	if (value === '') {
		await context.secrets.delete(SECRET_KEY);
		vscode.window.showInformationMessage('vLLM API key cleared.');
		return undefined;
	}

	await context.secrets.store(SECRET_KEY, value);
	vscode.window.showInformationMessage('vLLM API key saved.');
	return value;
}

export class VllmChatModelProvider implements vscode.LanguageModelChatProvider {
	constructor(private readonly context: vscode.ExtensionContext) {}

	private async createClient(): Promise<OpenAI | undefined> {
		const baseURL = getBaseUrl();
		const apiKey = await this.context.secrets.get(SECRET_KEY);
		if (!baseURL || !apiKey) {
			return undefined;
		}
		return new OpenAI({ baseURL, apiKey });
	}

	async provideLanguageModelChatInformation(
		options: { readonly silent: boolean },
		_token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelChatInformation[]> {
		const baseURL = getBaseUrl();
		let apiKey = await this.context.secrets.get(SECRET_KEY);

		if (!baseURL || !apiKey) {
			// Never prompt or surface UI when resolving silently.
			if (options.silent) {
				return [];
			}
			if (!baseURL) {
				vscode.window.showWarningMessage(
					'Set the `vllm.baseUrl` setting to your vLLM server before adding its models.',
				);
				return [];
			}
			apiKey = await setApiKey(this.context);
			if (!apiKey) {
				return [];
			}
		}

		const client = new OpenAI({ baseURL, apiKey });

		let models;
		try {
			const page = await client.models.list();
			models = page.data;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showErrorMessage(`Failed to fetch vLLM models: ${message}`);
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
		const client = await this.createClient();
		if (!client) {
			throw new Error('vLLM is not configured. Set `vllm.baseUrl` and run "vLLM: Set API Key".');
		}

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
