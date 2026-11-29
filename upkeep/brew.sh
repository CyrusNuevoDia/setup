#!/bin/bash
set -euo pipefail

brew update
brew upgrade -gry
brew cleanup
