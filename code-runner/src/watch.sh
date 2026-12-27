#!/bin/bash
# Stops one program once it holds more memory than a program may have.
#
#     watch.sh <process id> <MB>
#
# The container has room beyond that for the supervisor and for other programs, and this keeps
# it theirs. It looks every few milliseconds, without a new process for it.
# Standard input stays open for as long as the program is to be watched.
most=$(($2 * 1048576 / $(getconf PAGESIZE)))
while read -r _ all files _ <"/proc/$1/statm"; do
  # Without the pages of files, which the machine takes back when it needs them
  if ((all - files > most)); then
    kill -KILL "$1"
    exit
  fi
  read -rt 0.005
  (($? > 128)) || exit
done 2>/dev/null
