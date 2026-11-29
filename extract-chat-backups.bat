@echo off
rem Extracts compressed and merged chat backups, so that the original SillyTavern can read them.
rem Use --help to show the options.
node "%~dp0extract-chat-backups.mjs" %*
pause
