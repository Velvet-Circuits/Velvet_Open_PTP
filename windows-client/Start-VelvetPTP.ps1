[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)] [Guid]$InterfaceGuid,
    [ValidateRange(0,127)] [int]$Domain = 10,
    [switch]$AdjustClock,
    [switch]$LegacyTimestamp,
    [switch]$AllowSharedPorts,
    [string]$LogDirectory = (Join-Path $PSScriptRoot 'logs')
)

# Defaults to monitor-only (-t); never stops services, modifies drivers or
# changes the NIC. AllowSharedPorts is explicit for known coexistence tests.
$ErrorActionPreference = 'Stop'
if ($InterfaceGuid -eq [Guid]::Empty) { throw 'Specify a nonzero interface GUID.' }
$guid = $InterfaceGuid.ToString('B').ToUpperInvariant()
$exe = Join-Path $PSScriptRoot 'ptpd.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Not found: $exe" }
if (@(Get-Process ptpd -ErrorAction SilentlyContinue).Count -ne 0) {
    throw 'Another ptpd instance is running. Stop it normally before starting this client.'
}
$adapter = @(Get-NetAdapter -IncludeHidden | Where-Object { ([string]$_.InterfaceGuid).Trim('{}') -eq $InterfaceGuid.ToString() })
if ($adapter.Count -ne 1) { throw "The specified adapter GUID was not uniquely identified: $guid" }
if ($AdjustClock) {
    $who = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $who.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Clock adjustment requires an elevated PowerShell.' }
    if ((Get-Service W32Time).Status -ne 'Stopped') { throw 'W32Time is running. Stop it explicitly before enabling clock adjustment.' }
}
$listeners = @(Get-NetUDPEndpoint -ErrorAction Stop | Where-Object { $_.LocalPort -in 319,320 })
if ($listeners.Count) {
    Write-Host 'Existing PTP UDP listeners (no action taken):'
    $listeners | Select-Object LocalAddress,LocalPort,OwningProcess | Format-Table -AutoSize | Out-Host
    if (-not $AllowSharedPorts) { throw 'PTP ports already occupied. Use -AllowSharedPorts only for deliberate coexistence tests; no process will be stopped.' }
    Write-Warning 'Shared PTP ports may cause dropped or misdirected packets.'
}
$null = New-Item -ItemType Directory -Force -Path $LogDirectory
$log = Join-Path $LogDirectory ('velvet-ptp-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $PID + '.log')
$ptpArgs = @('-b', $guid, '-g', '-h', '-i', [string]$Domain, '-x', '-D')
if (-not $AdjustClock) { $ptpArgs += '-t' }
@("Velvet Open PTP Windows 0.1.11-preview; domain=$Domain; monitor_only=$(-not $AdjustClock); legacy=$LegacyTimestamp",
  "interface=$guid name=$($adapter[0].Name) description=$($adapter[0].InterfaceDescription) driver=$($adapter[0].DriverVersion)") | Tee-Object -FilePath $log
Write-Host "Log: $log"
if ($AdjustClock) { Write-Warning 'This run can adjust the system clock frequency. Stop with Ctrl+C; forced termination may leave adjustment active.' }
$previous = $env:PTPD_LEGACY_TIMESTAMP
$previousFast = $env:PTPD_FAST_INITIAL_STEP_MS
$exitCode = 1
try {
    Remove-Item Env:PTPD_FAST_INITIAL_STEP_MS -ErrorAction SilentlyContinue
    if ($LegacyTimestamp) { $env:PTPD_LEGACY_TIMESTAMP = '1' }
    else { Remove-Item Env:PTPD_LEGACY_TIMESTAMP -ErrorAction SilentlyContinue }
    $ErrorActionPreference = 'Continue'
    & $exe @ptpArgs 2>&1 | Tee-Object -FilePath $log -Append
    $exitCode = $LASTEXITCODE
} finally {
    if ($null -eq $previous) { Remove-Item Env:PTPD_LEGACY_TIMESTAMP -ErrorAction SilentlyContinue }
    else { $env:PTPD_LEGACY_TIMESTAMP = $previous }
    if ($null -eq $previousFast) { Remove-Item Env:PTPD_FAST_INITIAL_STEP_MS -ErrorAction SilentlyContinue }
    else { $env:PTPD_FAST_INITIAL_STEP_MS = $previousFast }
    Write-Host "Log retained: $log"
}
exit $exitCode
