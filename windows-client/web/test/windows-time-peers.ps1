# SPDX-License-Identifier: MIT
# Exercise real planning/journal/restore functions with in-memory doubles.
# Never touch machine registry, services, time or network.
$ErrorActionPreference='Stop'
$tokens=$null;$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\Manage-WindowsTime.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw ($errors | Out-String)}
foreach($name in 'Normalize-Peer','Expected-Peers','Require-Idle','Desired-Peers','Assert-PeerOwnership','Peer-Plan','Configure-Peers','Restore-Check','Restore-Peers') {
    $def=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
    if(!$def){throw "Missing function $name"}
    . ([ScriptBlock]::Create($def.Extent.Text))
}
function Assert($Truth,[string]$Message) { if (!$Truth) { throw $Message } }
function Refuses([scriptblock]$Work) { $failed=$false;try { & $Work | Out-Null } catch {$failed=$true};if(!$failed){throw 'Expected refusal'} }
$script:current='time.windows.com,0x9';$script:backup=$null;$script:time='Stopped';$script:ptpd=@()
$script:allowed=$true;$script:installed=$true;$script:failVerify=$false;$script:failWrite=$false;$script:writes=0
$Primary='192.168.25.249';$Secondary='time.google.com'
function Require-Installed { if (!$script:installed) {throw 'not installed'} }
function Require-Environment { if (!$script:allowed) {throw 'domain/policy'} }
function Read-State { [ordered]@{state=$script:time;ptpd=$script:ptpd} }
function Read-CurrentPeers { return $script:current }
function Read-PeerBackup { if ($null -ne $script:backup) { return ($script:backup | ConvertTo-Json | ConvertFrom-Json) } }
function Write-PeerBackup($Backup) { $script:backup=$Backup | ConvertTo-Json | ConvertFrom-Json }
function Clear-PeerBackup { $script:backup=$null }
function Set-CurrentPeers([string]$Value,[string]$Expected) {
    $null=Require-Idle;Require-Environment
    if ($script:current -cne $Expected) {throw 'concurrent change'}
    Assert ($null -ne $script:backup) 'backup must precede write'
    if ($script:failWrite) {throw 'write not confirmed'}
    $script:current=$Value;$script:writes++
}
function Require-Config { if ($script:failVerify) {throw 'verification failed'};Assert ($script:current -ceq (Desired-Peers)) 'desired peers must match' }

$p=Peer-Plan
Assert ($p.targetPeers -ceq '192.168.25.249,0x8 time.google.com,0xA') 'fallback flags'
Assert ($p.currentPeers -ceq 'time.windows.com,0x9' -and !$p.backupExists -and $script:writes -eq 0) 'preview read only'
Refuses {Configure-Peers 'stale'}
Assert ($null -eq $script:backup -and $script:writes -eq 0) 'stale request did not write'
$script:time='Running';Refuses {Peer-Plan};Refuses {Configure-Peers $script:current};$script:time='Stopped'
$script:ptpd=@(456);Refuses {Peer-Plan};$script:ptpd=@()
$script:allowed=$false;Refuses {Peer-Plan};$script:allowed=$true
$script:installed=$false;Refuses {Peer-Plan};$script:installed=$true
$Secondary=$Primary;Refuses {Peer-Plan};$Secondary='time.google.com'
$r=Configure-Peers $p.currentPeers
Assert ($r.backupExists -and $script:backup.original -ceq 'time.windows.com,0x9' -and $script:backup.applied -ceq $r.targetPeers -and $null -eq $script:backup.pending) 'verified journal'
$writes=$script:writes;$null=Configure-Peers $r.currentPeers
Assert ($script:writes -eq $writes) 'same value is a no-op'
$Secondary='time.cloudflare.com';$r=Configure-Peers $script:current
Assert ($script:backup.original -ceq 'time.windows.com,0x9' -and $script:current -ceq '192.168.25.249,0x8 time.cloudflare.com,0xA') 'repeat retains first original'
$prior=$script:current;$Secondary='time.example.com';$script:failVerify=$true
Refuses {Configure-Peers $prior};$script:failVerify=$false
Assert ($script:current -ceq $prior -and $script:backup.original -ceq 'time.windows.com,0x9') 'rollback retains previous and original'
$script:failWrite=$true;Refuses {Configure-Peers $prior};$script:failWrite=$false
Assert ($null -ne $script:backup -and $script:current -ceq $prior) 'unconfirmed write retains journal'
$script:current='other.example.com,0x8';Refuses {Peer-Plan};Refuses {Restore-Check};Refuses {Restore-Peers}
Assert ($script:current -ceq 'other.example.com,0x8' -and $null -ne $script:backup) 'never overwrite external change'
$script:current=$prior;$script:time='Running';Restore-Check;Refuses {Restore-Peers};$script:time='Stopped'
$null=Restore-Peers
Assert ($script:current -ceq 'time.windows.com,0x9' -and $null -eq $script:backup) 'verified restoration then journal removal'
# Model interruption after registry modification but before commit of journal.
$script:backup=[pscustomobject]@{version=1;original='time.windows.com,0x9';applied='192.168.25.249,0x8';pending='time.example.com,0x8'}
$script:current=$script:backup.pending;$null=Restore-Peers
Assert ($script:current -ceq 'time.windows.com,0x9' -and $null -eq $script:backup) 'pending write can be restored'
'Windows Time peer transaction mock checks: PASS'


# Guard tests exercise the production functions against mock SCM/registry.
foreach($name in 'Guard-Check','Acquire-Guard','Release-Guard') {
    $def=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
    if(!$def){throw "Missing function $name"}
    . ([ScriptBlock]::Create($def.Extent.Text))
}
$script:allowed=$true;$script:installed=$true;$script:guard=$null;$script:mode='auto';$script:time='Stopped';$script:ptpd=@()
function Require-Standalone { if (!$script:allowed) { throw 'policy' } }
function Read-State { [ordered]@{ state=$script:time;ptpd=$script:ptpd;startupMode=$script:mode;guarded=($null -ne $script:guard -and $script:mode -eq 'disabled') } }
function Read-Guard { return $script:guard }
function Write-Guard([string]$Mode) { $script:guard=$Mode }
function Clear-Guard { $script:guard=$null }
function Read-Startup { return $script:mode }
function Set-Startup([string]$Mode) { Assert ($null -ne $script:guard) 'journal before SCM write';$script:mode=$Mode }
function Stop-Time { Assert ($script:mode -eq 'disabled') 'disable before stop';$script:time='Stopped' }
foreach($originalMode in 'auto','delayed-auto','demand'){
    $script:mode=$originalMode;$script:time='Running'
    $s=Acquire-Guard $true
    Assert ($s.guarded -and $s.state -eq 'Stopped' -and $script:guard -eq $originalMode) 'acquire'
    $s=Release-Guard
    Assert (!$s.guarded -and $script:mode -eq $originalMode -and $null -eq $script:guard) 'restore exact startup'
}
$script:mode='disabled';Refuses {Acquire-Guard $false}
$script:mode='auto';$script:time='Stopped';$null=Acquire-Guard $false
$script:ptpd=@(17);Refuses {Release-Guard};Assert ($script:guard -eq 'auto') 'retain journal while ptpd exists'
$script:ptpd=@();$script:mode='demand';Refuses {Release-Guard};Assert ($script:guard -eq 'auto') 'retain on external change'
$script:mode='disabled';$null=Release-Guard;Assert ($script:mode -eq 'auto') 'recover surviving journal'
'Windows Time startup guard mock checks: PASS'
