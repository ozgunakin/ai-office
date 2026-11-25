#!/bin/bash
# Installs AI Office as a macOS login service. Same as: bin/ai-office start [--dry-run]
exec "$(cd "$(dirname "$0")/.." && pwd)/bin/ai-office" start "$@"
