#!/usr/bin/env bash

# Extracts compressed and merged chat backups, so that the original SillyTavern can read them.
# Use --help to show the options.

if ! command -v node &> /dev/null
then
    echo -e "\033[0;31mnode could not be found in PATH. Please install Node.js from https://nodejs.org/\033[0m"
    exit 1
fi

exec node "$(dirname "$0")/extract-chat-backups.mjs" "$@"
