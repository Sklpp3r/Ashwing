$ErrorActionPreference = 'SilentlyContinue'
Wait-Process -Id $env:ASHWING_PID -Timeout 30
$left = @($env:ASHWING_TARGETS -split '\|' | Where-Object { $_ })
# The browser inside the app needs a moment to let go of its files.
for ($i = 0; $i -lt 40 -and $left.Count; $i++) {
  foreach ($path in $left) { Remove-Item -LiteralPath $path -Recurse -Force }
  $left = @($left | Where-Object { Test-Path -LiteralPath $_ })
  if ($left.Count) { Start-Sleep -Milliseconds 500 }
}
if ($left.Count) { [void](New-Object -ComObject WScript.Shell).Popup($env:ASHWING_LEFT + "`n`n" + ($left -join "`n"), 0, 'Ashwing', 48) }
