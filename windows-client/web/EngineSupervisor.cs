// MIT; isolate one native engine in its own hidden Windows console.
// Stop uses CTRL_C_EVENT in that dedicated console. Never TerminateProcess.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;

namespace Velvet {
 public static class EngineSupervisor {
  [StructLayout(LayoutKind.Sequential)] struct SA { public int size; public IntPtr descriptor; [MarshalAs(UnmanagedType.Bool)] public bool inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI {
   public int cb; public string reserved, desktop, title; public int x,y,xSize,ySize,xChars,yChars,fill,flags;
   public short show, reserved2; public IntPtr reservedPtr, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public uint pid, tid; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFile(string name, uint access, uint share, ref SA sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr ps, IntPtr ts, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetConsoleProcessList([Out] uint[] pids, uint count);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GenerateConsoleCtrlEvent(uint control, uint group);
  static IntPtr Invalid = new IntPtr(-1);
  static Exception Failure(string context) { return new Win32Exception(Marshal.GetLastWin32Error(),context); }
  static void Say(string s) { Console.WriteLine(s); Console.Out.Flush(); }
  static void Stop(uint pid) {
   FreeConsole(); // The supervisor may inherit the shell's console. Never signal that console.
   if (!AttachConsole(pid)) throw Failure("AttachConsole failed");
   try {
    uint[] found = new uint[16]; uint count=GetConsoleProcessList(found,(uint)found.Length);
    uint self=(uint)Process.GetCurrentProcess().Id;
    if (count != 2 || !((found[0]==pid && found[1]==self)||(found[1]==pid && found[0]==self))) throw new InvalidOperationException("Dedicated console could not be verified; refusing to broadcast Ctrl+C");
    if (!SetConsoleCtrlHandler(IntPtr.Zero,true)) throw Failure("SetConsoleCtrlHandler failed");
    if (!GenerateConsoleCtrlEvent(0,0)) throw Failure("GenerateConsoleCtrlEvent failed");
   } finally { FreeConsole(); }
  }
  public static int Run(string engine, string args, string log) {
   bool launched=false;
   try { return RunCore(engine,args,log,ref launched); }
   catch { if(!launched) Say("NOT_STARTED"); throw; }
  }
  static int RunCore(string engine, string args, string log, ref bool launched) {
   engine=Path.GetFullPath(engine); log=Path.GetFullPath(log);
   if (engine.IndexOf('"')>=0) throw new ArgumentException("Engine path contains a quote");
   SA sa=new SA(); sa.size=Marshal.SizeOf(typeof(SA)); sa.inherit=true;
   IntPtr output=CreateFile(log,0x40000000,3,ref sa,1,0x80,IntPtr.Zero); // CREATE_NEW; shared read
   if (output==Invalid) throw Failure("Cannot open new log");
   IntPtr input=Invalid; PI pi=new PI();
   try {
    input=CreateFile("NUL",0x80000000,3,ref sa,3,0x80,IntPtr.Zero);
    if (input==Invalid) throw Failure("Cannot open NUL");
    SI si=new SI(); si.cb=Marshal.SizeOf(typeof(SI)); si.flags=0x101; si.show=0; si.input=input; si.output=output; si.error=output;
    if (!CreateProcess(engine,new StringBuilder("\""+engine+"\" "+args),IntPtr.Zero,IntPtr.Zero,true,0x10,IntPtr.Zero,Path.GetDirectoryName(engine),ref si,out pi)) throw Failure("CreateProcess failed");
    launched=true;
    CloseHandle(pi.thread); pi.thread=IntPtr.Zero;
   } finally { CloseHandle(output); if(input!=Invalid) CloseHandle(input); }
   try {
    Say("STARTED "+pi.pid);
    Task<string> request=Task.Factory.StartNew(()=>Console.ReadLine());
    Stopwatch elapsed=Stopwatch.StartNew(); long pending=-1; bool eof=false; bool sent=false;
    while(true) {
     uint wait=WaitForSingleObject(pi.process,150);
     if(wait==0) { uint code; if(!GetExitCodeProcess(pi.process,out code)) throw Failure("GetExitCodeProcess failed"); Say("EXIT "+code); return unchecked((int)code); }
     if(wait!=258) throw Failure("WaitForSingleObject failed");
     if(request!=null && request.IsCompleted && elapsed.ElapsedMilliseconds>=1500) {
      string cmd=request.Result; eof=cmd==null;
      request=eof?null:Task.Factory.StartNew(()=>Console.ReadLine());
      if((eof||cmd=="stop")&&!sent) {
       try { Stop(pi.pid); pending=elapsed.ElapsedMilliseconds; sent=true; Say("STOP_SENT"); }
       catch(Exception e) { Say("STOP_ERROR "+e.Message.Replace('\r',' ').Replace('\n',' ')); }
      }
     }
     if(sent && elapsed.ElapsedMilliseconds-pending>12000) { Say("STOP_TIMEOUT"); sent=false; }
    }
   } finally { CloseHandle(pi.process); }
  }
 }
}
