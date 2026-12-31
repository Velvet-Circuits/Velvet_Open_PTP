param([Parameter(Mandatory=$true)][string]$Directory,[switch]$FailBeforeLaunch)
$ErrorActionPreference='Stop'
try {
    if ($FailBeforeLaunch) {
        Add-Type -Path (Join-Path $PSScriptRoot '..\EngineSupervisor.cs')
        exit ([Velvet.EngineSupervisor]::Run((Join-Path $Directory 'missing.exe'),'',(Join-Path $Directory 'failed.log')))
    }
    $probe=Join-Path $Directory 'VelvetConsoleProbe.exe'
    Add-Type -TypeDefinition @'
using System;
using System.Threading;
public static class Probe {
 public static int Main() {
  ManualResetEvent stop=new ManualResetEvent(false);
  Console.CancelKeyPress+=(s,e)=>{ e.Cancel=true; stop.Set(); };
  Console.WriteLine("PROBE_READY");Console.Out.Flush();
  if(!stop.WaitOne(20000))return 7;
  Console.WriteLine("PROBE_GRACEFUL_EXIT");Console.Out.Flush();return 0;
 }
}
'@ -OutputAssembly $probe -OutputType ConsoleApplication
    Add-Type -Path (Join-Path $PSScriptRoot '..\EngineSupervisor.cs')
    exit ([Velvet.EngineSupervisor]::Run($probe,'',(Join-Path $Directory 'probe.log')))
} catch { [Console]::Error.WriteLine($_.Exception.ToString()); exit 1 }
