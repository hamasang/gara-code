# Security

## Reporting a vulnerability

Please report security vulnerabilities privately to the repository owner instead of opening a public issue. Include the affected version, reproduction steps, and potential impact. Do not include API keys, credentials, or private source code in a report.

## Execution model

Gara is a local coding agent. Depending on user approval and configuration, it can read and modify workspace files, access configured network endpoints, and run shell commands. Review requested actions before approval, use `--yes` only in disposable or trusted workspaces, and keep credentials out of project files.

Gara stores its user configuration outside the project workspace. Never commit the configuration directory or share logs that may contain private prompts, source code, endpoint details, or command output.

## Supported versions

Security fixes are provided for the latest released version.
