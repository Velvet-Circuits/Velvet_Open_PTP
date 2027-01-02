# Tests ONLY the extracted pure configuration functions. No service/registry operations.
$ErrorActionPreference='Stop'
$tokens=$null;$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\Manage-WindowsTime.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw ($errors | Out-String)}
foreach($name in 'Normalize-Peer','Require-Standalone','Require-Environment','Expected-Peers','Require-Config') {
    $def=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
    if(!$def){throw "Missing function $name"}
    . ([ScriptBlock]::Create($def.Extent.Text))
}
$base='Mock:'
$Primary='192.168.25.249';$Secondary=''
$script:domain=$false;$script:policy=$false;$script:type='NTP';$script:servers='192.168.25.249,0x8';$script:enabled=1;$script:serverEnabled=0;$script:start=3
function Get-CimInstance { [pscustomobject]@{PartOfDomain=$script:domain} }
function Test-Path { return $script:policy }
function Get-ItemProperty {
    param([string]$LiteralPath)
    if($LiteralPath -like '*Parameters'){return [pscustomobject]@{Type=$script:type;NtpServer=$script:servers}}
    if($LiteralPath -like '*NtpClient'){return [pscustomobject]@{Enabled=$script:enabled}}
    if($LiteralPath -like '*NtpServer'){return [pscustomobject]@{Enabled=$script:serverEnabled}}
    return [pscustomobject]@{Start=$script:start}
}
function Test-GuardMarker { return $false }
function Get-ChildItem { return @() }
function Refuses([scriptblock]$Work) {
    $failed=$false;try { & $Work } catch {$failed=$true}
    if(!$failed){throw 'Expected configuration refusal'}
}
Require-Config
$Secondary='time.example';$script:servers='192.168.25.249,0x8 time.example,0xA';Require-Config
$script:servers='192.168.25.249,0x8 wrong.example,0x9';Refuses {Require-Config}
$script:servers='192.168.25.249,0x4 time.example,0x9';Refuses {Require-Config}
$script:servers='192.168.25.249,0x8 time.example,0x9'
$script:domain=$true;Refuses {Require-Config};$script:domain=$false
$script:policy=$true;Refuses {Require-Config};$script:policy=$false
$script:type='NT5DS';Refuses {Require-Config};$script:type='NTP'
$script:serverEnabled=1;Refuses {Require-Config};$script:serverEnabled=0
$script:start=4;Refuses {Require-Config};$script:start=3
Require-Config
'Windows Time config mock checks: PASS'
