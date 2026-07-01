import * as vscode from 'vscode';
import { VENDOR, VllmChatModelProvider } from './provider';

// This method is called when your extension is activated. The extension is
// activated when VS Code needs the vLLM model provider.
export function activate(context: vscode.ExtensionContext) {
	context.subscriptions.push(
		vscode.lm.registerLanguageModelChatProvider(VENDOR, new VllmChatModelProvider()),
	);
}

// This method is called when your extension is deactivated.
export function deactivate() {}
