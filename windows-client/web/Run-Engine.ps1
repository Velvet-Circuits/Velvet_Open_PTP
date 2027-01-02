[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Engine,
    [Parameter(Mandatory=$true)][Guid]$InterfaceGuid,
    [Parameter(Mandatory=$true)][ValidateRange(0,127)][int]$Domain,
    [Parameter(Mandatory=$true)][string]$Log,
    [switch]$AdjustClock,
    [switch]$LegacyTimestamp,
    [switch]$AllowSharedPorts,
    [ValidateRange(0,500)][int]$FastInitialThresholdMs=0
)
$ErrorActionPreference='Stop'
try {
    if ($InterfaceGuid -eq [Guid]::Empty) { throw 'Specify a nonzero interface GUID.' }
    $guid = $InterfaceGuid.ToString('B').ToUpperInvariant()
    if (-not (Test-Path -LiteralPath $Engine -PathType Leaf)) { throw 'ptpd.exe not found.' }
    if (@(Get-Process ptpd -ErrorAction SilentlyContinue).Count) { throw 'A ptpd instance already exists.' }
    $adapter = @(Get-NetAdapter -IncludeHidden | Where-Object { ([Guid]$_.InterfaceGuid) -eq $InterfaceGuid })
    if ($adapter.Count -ne 1 -or $adapter[0].Status -ne 'Up') { throw 'Select a unique, connected network adapter.' }
    if ($AdjustClock) {
        $who = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
        if (-not $who.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Clock adjustment requires elevation.' }
        if ((Get-Service W32Time).Status -ne 'Stopped') { throw 'Windows Time must be stopped before active adjustment.' }
        $guard=Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Velvet Circuits\Open PTP\Windows Client' -Name W32TimeGuardV1
        if ($guard.W32TimeGuardV1 -notin 'auto','delayed-auto','demand' -or
            (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\W32Time').Start -ne 4) {
            throw 'Exclusive Windows Time startup guard is not confirmed.'
        }
    }
    if (-not $AllowSharedPorts -and @(Get-NetUDPEndpoint | Where-Object { $_.LocalPort -in 319,320 }).Count) { throw 'UDP 319/320 are occupied; no process was stopped.' }
    if ($LegacyTimestamp) { $env:PTPD_LEGACY_TIMESTAMP='1' } else { Remove-Item Env:PTPD_LEGACY_TIMESTAMP -ErrorAction SilentlyContinue }
    if ($FastInitialThresholdMs -ne 0) {
        if (-not $AdjustClock -or $FastInitialThresholdMs -lt 50) { throw 'Fast initial sync requires active PTP and a threshold from 50 to 500 ms.' }
        $env:PTPD_FAST_INITIAL_STEP_MS = $FastInitialThresholdMs.ToString([Globalization.CultureInfo]::InvariantCulture)
    } else { Remove-Item Env:PTPD_FAST_INITIAL_STEP_MS -ErrorAction SilentlyContinue }
    $arguments = "-b $guid -g -h -i $Domain -x -D"
    if (-not $AdjustClock) { $arguments += ' -t' }
    Add-Type -Path (Join-Path $PSScriptRoot 'EngineSupervisor.cs')
} catch { [Console]::WriteLine('NOT_STARTED'); [Console]::Out.Flush(); [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
# After entry into the native supervisor, a generic exception does not prove that
# CreateProcess failed. Only the native supervisor may certify NOT_STARTED now.
try {
    $code = [Velvet.EngineSupervisor]::Run($Engine,$arguments,$Log)
    exit $code
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
