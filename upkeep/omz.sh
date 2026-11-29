#!/bin/bash
set -euo pipefail

# This is the unattended updater that `omz update` invokes.
ZSH="${ZSH:-$HOME/.oh-my-zsh}" exec /bin/zsh -f "${ZSH:-$HOME/.oh-my-zsh}/tools/upgrade.sh"
