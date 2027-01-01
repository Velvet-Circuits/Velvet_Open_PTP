# SPDX-License-Identifier: MIT
# Fixed, local-only Windows Time operations for the explicit managed NTP policy.
# Never changes the service start type, registry, GPO, peer list or other services.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('State','Check','Start','Stop','Status')][string]$Action,
    [string]$Primary='',
    [string]$Secondary=''
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$base='HKLM:\SYSTEM\CurrentControlSet\Services\W32Time'
$w32tm=Join-Path ([Environment]::SystemDirectory) 'w32tm.exe'
function Read-State {
    $s=Get-Service -Name W32Time -ErrorAction Stop
    $p=@(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq 'ptpd' } | ForEach-Object { $_.Id })
    return [ordered]@{state=[string]$s.Status;ptpd=$p}
}
function Normalize-Peer([string]$Name) {
    $n=$Name.Trim().TrimEnd('.').ToLowerInvariant()
    if (!$n) { return '' }
    $ip=$null
    if ([System.Net.IPAddress]::TryParse($n,[ref]$ip)) { return $n }
    if ($n.Length -gt 253 -or @($n.Split('.') | Where-Object { $_ -notmatch '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' }).Count) {
        throw 'Invalid NTP peer name.'
    }
    return $n
}
function Require-Config {
    # Conservative preview: don't assume or override domain/GPO time policy.
    if ((Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).PartOfDomain) { throw 'Automatic Windows Time fallback is not supported on domain-joined computers in this preview.' }
    if (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\W32Time') { throw 'Windows Time policy exists; automatic fallback will not change or override it.' }
    $parameters=Get-ItemProperty -LiteralPath "$base\Parameters"
    $service=Get-ItemProperty -LiteralPath $base
    $client=Get-ItemProperty -LiteralPath "$base\TimeProviders\NtpClient"
    $server=Get-ItemProperty -LiteralPath "$base\TimeProviders\NtpServer"
    if ($service.Start -notin 2,3) { throw 'Windows Time startup configuration must be Manual or Automatic.' }
    if ($parameters.Type -ne 'NTP' -or $client.Enabled -ne 1 -or $server.Enabled -ne 0) { throw 'Use an existing manual NTP client configuration (Type=NTP, NtpClient enabled, NtpServer disabled).' }
    $expected=@((Normalize-Peer $Primary),(Normalize-Peer $Secondary) | Where-Object { $_ })
    if (!$Primary -or $expected.Count -lt 1 -or $expected.Count -gt 2 -or @($expected | Sort-Object -Unique).Count -ne $expected.Count) { throw 'Specify one or two distinct trusted peers.' }
    $configured=@(([string]$parameters.NtpServer).Trim() -split '\s+' | ForEach-Object {
        if ($_ -notmatch '^([^,]+),0x([0-9a-fA-F]+)$') { throw 'Every existing NTP peer must have explicit client-mode flags.' }
        $peer=$Matches[1];$flags=[Convert]::ToInt32($Matches[2],16)
        if (($flags -band 8) -eq 0 -or ($flags -band 4) -ne 0) { throw 'Existing NTP peer is not in explicit client mode (0x8).' }
        Normalize-Peer $peer
    })
    if ($configured.Count -ne $expected.Count -or @(Compare-Object @($expected | Sort-Object) @($configured | Sort-Object)).Count) {
        throw ('Trusted peers must exactly match Windows Time existing NtpServer: '+$parameters.NtpServer)
    }
    foreach($p in Get-ChildItem -LiteralPath "$base\TimeProviders") {
        if ($p.PSChildName -notin 'NtpClient','NtpServer','VMICTimeProvider') {
            $props=Get-ItemProperty -LiteralPath $p.PSPath
            if ($props.Enabled -eq 1 -and $props.InputProvider -eq 1) { throw 'An additional Windows Time input provider is enabled.' }
        }
    }
}
try {
    $identity=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevated Windows Time management requires administrator approval.' }
    switch ($Action) {
        'State' { $out=Read-State }
        'Check' {
            Require-Config
            $out=Read-State
            if ($out.state -ne 'Stopped' -or $out.ptpd.Count) { throw 'Start the clock policy only with Windows Time stopped and no ptpd process.' }
        }
        'Start' {
            Require-Config
            $out=Read-State
            if ($out.state -ne 'Stopped' -or $out.ptpd.Count) { throw 'Refusing Windows Time start: previous PTP exit or Windows Time stopped state not confirmed.' }
            Start-Service -Name W32Time -ErrorAction Stop
            $s=Get-Service -Name W32Time
            $s.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Running,[TimeSpan]::FromSeconds(15))
            $out=Read-State
            if ($out.state -ne 'Running' -or $out.ptpd.Count) { throw 'Windows Time start or PTP process exclusion not confirmed.' }
            # Normal Windows Time policy handles the actual correction; no force/step API.
            # A resync request is best effort, not proof of synchronization.
            try { & $w32tm /resync /rediscover /nowait 2>&1 | Out-Null } catch {}
        }
        'Stop' {
            $out=Read-State
            if ($out.state -ne 'Stopped') {
                # sc.exe does not recursively stop dependent services.
                & (Join-Path ([Environment]::SystemDirectory) 'sc.exe') stop W32Time | Out-Null
                $s=Get-Service -Name W32Time
                $s.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped,[TimeSpan]::FromSeconds(15))
            }
            $out=Read-State
            if ($out.state -ne 'Stopped') { throw 'Windows Time stop not confirmed.' }
        }
        'Status' {
            Require-Config
            $out=Read-State
            if ($out.state -ne 'Running') { throw 'Windows Time is not running.' }
            $source=@(& $w32tm /query /source 2>&1);$sourceOK=$LASTEXITCODE -eq 0
            $status=@(& $w32tm /query /status /verbose 2>&1);$statusOK=$LASTEXITCODE -eq 0
            $out.source=($source -join "`n").Trim()
            $out.status=($status -join "`n").Trim()
            $out.queryOk=$sourceOK -and $statusOK
        }
    }
    [pscustomobject]$out | ConvertTo-Json -Depth 4 -Compress
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
