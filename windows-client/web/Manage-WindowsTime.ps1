# SPDX-License-Identifier: MIT
# Fixed, local-only Windows Time operations for the explicit managed NTP policy.
# Explicit Configure/Restore changes ONLY the manual NtpServer REG_SZ while stopped.
# Other actions never edit configuration. No domain/GPO, provider or startup-type changes.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('State','Check','Start','Stop','Status','Plan','Configure','RestoreCheck','Restore')][string]$Action,
    [string]$Primary='',
    [string]$Secondary='',
    [string]$ExpectedCurrentBase64=''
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
function Require-Environment {
    # Conservative preview: don't assume or override domain/GPO time policy.
    if ((Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).PartOfDomain) { throw 'Automatic Windows Time fallback is not supported on domain-joined computers in this preview.' }
    if (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\W32Time') { throw 'Windows Time policy exists; automatic fallback will not change or override it.' }
    $parameters=Get-ItemProperty -LiteralPath "$base\Parameters"
    $service=Get-ItemProperty -LiteralPath $base
    $client=Get-ItemProperty -LiteralPath "$base\TimeProviders\NtpClient"
    $server=Get-ItemProperty -LiteralPath "$base\TimeProviders\NtpServer"
    if ($service.Start -notin 2,3) { throw 'Windows Time startup configuration must be Manual or Automatic.' }
    if ($parameters.Type -ne 'NTP' -or $client.Enabled -ne 1 -or $server.Enabled -ne 0) { throw 'Use an existing manual NTP client configuration (Type=NTP, NtpClient enabled, NtpServer disabled).' }
    foreach($p in Get-ChildItem -LiteralPath "$base\TimeProviders") {
        if ($p.PSChildName -notin 'NtpClient','NtpServer','VMICTimeProvider') {
            $props=Get-ItemProperty -LiteralPath $p.PSPath
            if ($props.Enabled -eq 1 -and $props.InputProvider -eq 1) { throw 'An additional Windows Time input provider is enabled.' }
        }
    }
    return $parameters
}
function Expected-Peers {
    $primaryName=Normalize-Peer $Primary
    $expected=@($primaryName,(Normalize-Peer $Secondary) | Where-Object { $_ })
    if (!$primaryName -or $expected.Count -lt 1 -or $expected.Count -gt 2 -or @($expected | Sort-Object -Unique).Count -ne $expected.Count) { throw 'Specify one or two distinct trusted peers.' }
    $expected
}
function Require-Config {
    $parameters=Require-Environment
    $expected=@(Expected-Peers)
    $configured=@(([string]$parameters.NtpServer).Trim() -split '\s+' | ForEach-Object {
        if ($_ -notmatch '^([^,]+),0x([0-9a-fA-F]+)$') { throw 'Every existing NTP peer must have explicit client-mode flags.' }
        $peer=$Matches[1];$flags=[Convert]::ToInt32($Matches[2],16)
        if (($flags -band 8) -eq 0 -or ($flags -band 4) -ne 0) { throw 'Existing NTP peer is not in explicit client mode (0x8).' }
        Normalize-Peer $peer
    })
    if ($configured.Count -ne $expected.Count -or @(Compare-Object @($expected | Sort-Object) @($configured | Sort-Object)).Count) {
        throw ('Trusted peers must exactly match Windows Time existing NtpServer: '+$parameters.NtpServer)
    }
}

# Both the elevated management server and installed x64 lifecycle helper use
# this protected machine-wide key. Never load a rollback file from a user directory.
$leaseKey='SOFTWARE\Velvet Circuits\Open PTP\Windows Client'
$peerKey='SYSTEM\CurrentControlSet\Services\W32Time\Parameters'
$backupName='NtpPeerBackupV1'
function Open-MachineKey([string]$Path,[bool]$Writable) {
    $h=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry64)
    try {
        $key=$h.OpenSubKey($Path,$Writable)
        if (!$key) { throw 'Required machine registry key is missing.' }
        return $key
    } finally { $h.Dispose() }
}
function Require-Installed {
    $expected=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Velvet Open PTP Windows Client\web'
    if ([IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') -ine [IO.Path]::GetFullPath($expected).TrimEnd('\')) { throw 'Peer configuration requires the machine-wide Program Files installation; portable use is read-only.' }
    $k=Open-MachineKey $leaseKey $false
    try {
        $marker=$k.GetValue('InitialW32TimeRunning')
        if ($marker -isnot [int] -or $marker -notin 0,1) { throw 'No valid setup ownership marker. Repair the machine-wide installation first.' }
    } finally { $k.Dispose() }
}
function Require-Idle([bool]$AllowRunningTime=$false) {
    $state=Read-State
    if ($state.ptpd.Count -or ($state.state -ne 'Stopped' -and (!$AllowRunningTime -or $state.state -ne 'Running'))) { throw 'Stop Velvet and Windows Time before configuring NTP peers. No other ptpd process may be running.' }
    return $state
}
function Read-CurrentPeers {
    $k=Open-MachineKey $peerKey $false
    try {
        if ($k.GetValueKind('NtpServer') -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'Existing NtpServer is not a REG_SZ value.' }
        $value=$k.GetValue('NtpServer')
        if ($value -isnot [string] -or $value.Length -gt 4096) { throw 'Unexpected Windows Time peer value.' }
        return $value
    } finally { $k.Dispose() }
}
function Set-CurrentPeers([string]$Value,[string]$Expected) {
    $null=Require-Environment
    $null=Require-Idle
    $k=Open-MachineKey $peerKey $true
    try {
        if ($k.GetValueKind('NtpServer') -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'Existing NtpServer value type changed.' }
        if ([string]$k.GetValue('NtpServer') -cne $Expected) { throw 'Windows Time peers changed immediately before write.' }
        $k.SetValue('NtpServer',$Value,[Microsoft.Win32.RegistryValueKind]::String);$k.Flush()
    } finally { $k.Dispose() }
    if ((Read-CurrentPeers) -cne $Value) { throw 'NTP peer write could not be verified.' }
    $null=Require-Idle
}
function Read-PeerBackup {
    $k=Open-MachineKey $leaseKey $false
    try {
        $raw=$k.GetValue($backupName)
        if ($null -eq $raw) { return $null }
        if ($raw -isnot [string] -or $raw.Length -gt 20000) { throw 'Invalid protected NTP backup.' }
        $b=ConvertFrom-Json -InputObject $raw
        if ($null -eq $b -or $b.version -ne 1 -or $b.original -isnot [string] -or $b.applied -isnot [string] -or
            ($null -ne $b.pending -and $b.pending -isnot [string]) -or $b.original.Length -gt 4096 -or $b.applied.Length -gt 4096 -or
            ($null -ne $b.pending -and $b.pending.Length -gt 4096)) { throw 'Invalid protected NTP backup.' }
        return $b
    } finally { $k.Dispose() }
}
function Write-PeerBackup($Backup) {
    $k=Open-MachineKey $leaseKey $true
    try {
        $k.SetValue($backupName,($Backup | ConvertTo-Json -Compress),[Microsoft.Win32.RegistryValueKind]::String);$k.Flush()
    } finally { $k.Dispose() }
}
function Clear-PeerBackup {
    $k=Open-MachineKey $leaseKey $true
    try { $k.DeleteValue($backupName,$false);$k.Flush() } finally { $k.Dispose() }
}
function Assert-PeerOwnership($Backup,[string]$Current) {
    if ($null -ne $Backup -and $Current -cne $Backup.original -and $Current -cne $Backup.applied -and
        ($null -eq $Backup.pending -or $Current -cne $Backup.pending)) {
        throw 'Windows Time peers changed outside Velvet; protected original backup retained. Review the external change before configuring or uninstalling.'
    }
}
function Desired-Peers {
    $expected=@(Expected-Peers)
    $desired=$expected[0]+',0x8'
    if ($expected.Count -eq 2) { $desired+=' '+$expected[1]+',0xA' }
    return $desired
}
function Peer-Plan {
    Require-Installed
    $null=Require-Environment
    $out=Require-Idle
    $current=Read-CurrentPeers;$b=Read-PeerBackup
    Assert-PeerOwnership $b $current
    $out.currentPeers=$current;$out.targetPeers=Desired-Peers;$out.backupExists=($null -ne $b)
    return $out
}
function Configure-Peers([string]$Expected) {
    $out=Peer-Plan
    if ($out.currentPeers -cne $Expected) { throw 'Windows Time peers changed after preview; preview again before confirming.' }
    $current=$out.currentPeers;$desired=$out.targetPeers
    if ($current -ceq $desired) { return $out }
    $b=Read-PeerBackup
    Assert-PeerOwnership $b $current
    $original=$current
    if ($null -ne $b) { $original=$b.original }
    # Record original and both transaction endpoints BEFORE writing. A crash
    # either before or after the write leaves enough information to restore.
    $transaction=[ordered]@{version=1;original=$original;applied=$current;pending=$desired}
    Write-PeerBackup $transaction
    $writeConfirmed=$false
    try {
        if ((Read-CurrentPeers) -cne $current) { throw 'Windows Time changed before write; no peer overwrite attempted.' }
        Set-CurrentPeers $desired $current
        $writeConfirmed=$true
        Require-Config
        $transaction.applied=$desired;$transaction.pending=$null
        Write-PeerBackup $transaction
    } catch {
        # Only roll back a value known to be ours. Never overwrite an unexpected
        # external change; leave the journal for a later safe recovery.
        $reason=$_.Exception.Message
        try {
            $observed=Read-CurrentPeers
            if ($writeConfirmed -and $observed -ceq $desired) { Set-CurrentPeers $current $desired }
            elseif ($observed -cne $current) { throw 'External peer value changed; automatic rollback refused.' }
            $transaction.applied=$current;$transaction.pending=$null
            Write-PeerBackup $transaction
        } catch { throw ('NTP configuration failed; protected backup retained, rollback not confirmed: '+$reason+'; '+$_.Exception.Message) }
        throw ('NTP configuration failed; previous peer value retained: '+$reason)
    }
    return (Peer-Plan)
}
function Restore-Check {
    Require-Installed
    $b=Read-PeerBackup
    if ($null -eq $b) { return }
    $null=Require-Environment
    $null=Require-Idle $true
    Assert-PeerOwnership $b (Read-CurrentPeers)
}
function Restore-Peers {
    Require-Installed
    $b=Read-PeerBackup
    if ($null -eq $b) { return (Read-State) }
    Restore-Check
    $out=Require-Idle
    $current=Read-CurrentPeers
    Assert-PeerOwnership $b $current
    if ($current -cne $b.original) { Set-CurrentPeers $b.original $current }
    if ((Read-CurrentPeers) -cne $b.original) { throw 'Original NTP peers could not be verified; backup retained.' }
    Clear-PeerBackup
    return $out
}

try {
    $identity=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevated Windows Time management requires administrator approval.' }
    switch ($Action) {
        'State' { $out=Read-State }
        'Plan' { $out=Peer-Plan }
        'Configure' {
            if (!$ExpectedCurrentBase64 -or $ExpectedCurrentBase64.Length -gt 24000) { throw 'Explicit peer preview required.' }
            $expected=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ExpectedCurrentBase64))
            # Prefix protects the empty-string case during native argument parsing.
            if (!$expected.StartsWith('v1:')) { throw 'Invalid peer preview.' }
            $out=Configure-Peers $expected.Substring(3)
        }
        'RestoreCheck' { Restore-Check; $out=Read-State }
        'Restore' { $out=Restore-Peers }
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
