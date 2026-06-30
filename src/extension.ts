import * as vscode from 'vscode';
import { setApiKey, VENDOR, VllmChatModelProvider } from './provider';

// This method is called when your extension is activated. The extension is
// activated when VS Code needs the vLLM model provider, or when the user runs
// the "vLLM: Set API Key" command.
export function activate(context: vscode.ExtensionContext) {
	context.subscriptions.push(
		vscode.commands.registerCommand('vllm-model-provider.setApiKey', () => setApiKey(context)),
		vscode.lm.registerLanguageModelChatProvider(VENDOR, new VllmChatModelProvider(context)),
	);
}

// This method is called when your extension is deactivated.
export function deactivate() {}
