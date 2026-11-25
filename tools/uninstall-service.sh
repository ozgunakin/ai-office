#!/bin/bash
# Stops AI Office and removes the login service; data in ~/.ai-office is kept. Same as: bin/ai-office uninstall
exec "$(cd "$(dirname "$0")/.." && pwd)/bin/ai-office" uninstall
