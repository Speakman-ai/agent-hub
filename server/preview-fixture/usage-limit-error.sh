#!/bin/sh
# What Claude Code answers once an API spend limit is reached. Access returns on the
# date of the error this stands in for, and after that on the first of next month.
back=2027-02-01
if [ "$(date -u +%Y%m%d)" -ge 20270201 ]; then
  back="$(date -u -d "$(date -u +%Y-%m-01) +1 month" +%Y-%m-%d)"
fi
printf 'API Error: 400 You have reached your specified API usage limits. You will regain access on %s at 00:00 UTC.' "$back"
