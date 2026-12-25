Focused checks for our upstream pull request candidates.

Put the candidate commit and the commands in `request.json`, then push this branch.
Candidates live under `refs/maint/`, so testing one does not change its pull request.
Logs are public. Use synthetic data only, and never add secrets.

A push to this branch starts the run. Push again to rerun.
