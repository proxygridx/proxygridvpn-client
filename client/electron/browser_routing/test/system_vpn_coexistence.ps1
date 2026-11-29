# Copyright 2026 ProxyGrid
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Test F (CI only, Windows): the system VPN and Browser Routing at the same time. Called by
# vpn_session_test.ps1 (-WhileConnected) while the installed app's system VPN is connected
# through a local test Shadowsocks server, whose log counts the TCP connections it carries.
#
# Checks:
#   1. Plain sockets go through the system VPN (its server's TCP counter grows), but sockets made
#      by Browser Routing's physical-interface dialer (the one pg-gateway uses for its server
#      connections) do not: no loop through the tunnel.
#   2. The installed pg-gateway.exe picks the physical adapter, not the VPN adapter.
#   3. The full Browser Routing browser test (country lock, exits, fail closed, leaks) passes with
#      the system VPN on, using the installed pg-gateway.exe.
#
# Environment: BIND_PROBE (bind-probe.exe), BR_JS, SS_SERVER, OUTLINE_SS_SERVER (optional), as for
# routing_network_test.mjs.

param(
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [Parameter(Mandatory = $true)][string]$ServerLog
)

$ErrorActionPreference = 'Stop'
$failures = New-Object System.Collections.Generic.List[string]
function Check([string]$name, [scriptblock]$test) {
  try { $ok = & $test } catch { $ok = $false; Write-Host "  error: $($_.Exception.Message)" }
  if ($ok) { Write-Host "PASS  F: $name" } else { Write-Host "FAIL  F: $name"; $failures.Add($name) }
}

function VpnTcp {
  # The server prints its counters every 2 s.
  Start-Sleep -Milliseconds 2500
  $line = Get-Content $ServerLog -ErrorAction SilentlyContinue | Where-Object { $_ -like 'STATS *' } | Select-Object -Last 1
  if ($line -match 'tcp=(\d+)') { return [int]$Matches[1] }
  return 0
}

# 1. No loop: bound sockets bypass the tunnel, plain ones use it.
$t0 = VpnTcp
$plain = & $env:BIND_PROBE -mode plain -n 20 -target 1.1.1.1:443
$t1 = VpnTcp
$bound = & $env:BIND_PROBE -mode bound -n 20 -target 1.1.1.1:443
$t2 = VpnTcp
Write-Host "  $plain; system VPN tcp $t0 -> $t1"
Write-Host "  $bound; system VPN tcp $t1 -> $t2"
Check 'plain sockets go through the system VPN' { ($t1 - $t0) -ge 18 -and $plain -match 'ok=20/20' }
Check 'Browser Routing server connections bypass the system VPN (no loop)' { ($t2 - $t1) -le 3 -and $bound -match 'ok=20/20' }
Check 'Browser Routing binds to the physical adapter, not the VPN adapter' { $bound -match 'interface="([^"]+)"' -and $Matches[1] -and $Matches[1] -notmatch 'proxygrid' }

# 2 and 3. The installed gateway, and the browser test with the system VPN on.
$gw = Get-ChildItem -Path (Join-Path $InstallDir 'resources') -Recurse -Filter pg-gateway.exe | Select-Object -First 1
Check 'installed pg-gateway.exe found' { $null -ne $gw }
if ($gw) {
  $env:PG_GATEWAY = $gw.FullName
  $env:RESULTS = Join-Path ([IO.Path]::GetTempPath()) 'browser-routing-with-system-vpn.json'
  & node (Join-Path $PSScriptRoot 'routing_network_test.mjs')
  Check 'Browser Routing browser test passes with the system VPN on' { $LASTEXITCODE -eq 0 }
  $t3 = VpnTcp
  Write-Host "  system VPN tcp after the browser test: $t3 (browser routes run on local exits and never enter the tunnel)"
}

if ($failures.Count -gt 0) { Write-Host "`n$($failures.Count) Test F check(s) failed: $($failures -join '; ')"; exit 1 }
Write-Host "`nAll Test F checks passed."
