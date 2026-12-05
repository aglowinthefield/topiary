# Runs the Topiary server for the Windows task that `topiary service install` registers. Task Scheduler starts this
# at logon. It loads topiary.env, runs `npm start`, and starts the server again 5 seconds after it exits, whether it
# crashed or exited to load an update: Task Scheduler's own restart on failure ignores a clean exit.
# `topiary service stop` ends this task first, then the server.
param(
  [Parameter(Mandatory = $true)] [string] $EnvFile,
  [Parameter(Mandatory = $true)] [string] $Npm
)

while ($true) {
  # Read on every start, so `topiary service restart` applies an edited env file. Lines are NAME=value; quotes
  # around a value are dropped, and comments and blank lines are skipped.
  if (Test-Path -LiteralPath $EnvFile) {
    foreach ($line in Get-Content -LiteralPath $EnvFile) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
        $name = $Matches[1]
        $value = $Matches[2].Trim()
        if ($value -match '^(["''])(.*)\1$') { $value = $Matches[2] }
        [Environment]::SetEnvironmentVariable($name, $value)
      }
    }
  }
  & $Npm start
  Start-Sleep -Seconds 5
}
