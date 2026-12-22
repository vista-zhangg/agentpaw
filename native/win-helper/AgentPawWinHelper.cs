using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace AgentPawWinHelper {
  internal static class Program {
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect {
      public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo {
      public int Size;
      public Rect Monitor, Work;
      public uint Flags;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry32W {
      public uint dwSize;
      public uint cntUsage;
      public uint th32ProcessID;
      public IntPtr th32DefaultHeapID;
      public uint th32ModuleID;
      public uint cntThreads;
      public uint th32ParentProcessID;
      public int pcPriClassBase;
      public uint dwFlags;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
      public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeString {
      public ushort Length;
      public ushort MaximumLength;
      public IntPtr Buffer;
    }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr window);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int count);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] private static extern void SwitchToThisWindow(IntPtr h, bool alt);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out Rect rect, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref ProcessEntry32W lppe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref ProcessEntry32W lppe);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);
    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass, IntPtr processInformation, uint processInformationLength, out uint returnLength);

    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const int ProcessCommandLineInformation = 60;
    private const uint STATUS_INFO_LENGTH_MISMATCH = 0xC0000004;
    private const uint STATUS_BUFFER_TOO_SMALL = 0xC0000023;
    private const uint STATUS_BUFFER_OVERFLOW = 0x80000005;

    private static IntPtr lastForeground = IntPtr.Zero;

    public static int Main(string[] args) {
      Console.OutputEncoding = new UTF8Encoding(false);
      if (args == null || args.Length == 0) {
        Console.Error.WriteLine("usage: agentpaw-win-helper <presence|focus|pidwalk> ...");
        return 2;
      }
      switch (args[0]) {
        case "presence":
          return RunPresence(args);
        case "focus":
          return RunFocus(args);
        case "pidwalk":
          return RunPidWalk(args);
        default:
          Console.Error.WriteLine("unknown command: " + args[0]);
          return 2;
      }
    }

    private static void EnableDpiAwareness() {
      try {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
      } catch (EntryPointNotFoundException) {
        try { SetProcessDPIAware(); } catch {}
      } catch {}
    }

    private static int ReadPresence(uint ownProcessId, StringBuilder classNameBuf) {
      IntPtr window = GetForegroundWindow();
      bool changed = window != lastForeground;
      lastForeground = window;
      int foregroundFlag = changed ? 2 : 0;
      if (window == IntPtr.Zero || window == GetDesktopWindow() || window == GetShellWindow()
          || !IsWindowVisible(window) || IsIconic(window)) {
        return foregroundFlag;
      }
      uint processId;
      GetWindowThreadProcessId(window, out processId);
      if (ownProcessId > 0 && processId == ownProcessId) return 0;

      classNameBuf.Length = 0;
      GetClassName(window, classNameBuf, classNameBuf.Capacity);
      string windowClass = classNameBuf.ToString();
      if (windowClass == "Progman" || windowClass == "WorkerW" || windowClass == "Shell_TrayWnd"
          || windowClass == "Shell_SecondaryTrayWnd") {
        return foregroundFlag;
      }
      if (IsZoomed(window) && (GetWindowLong(window, -16) & 0x00C00000) == 0x00C00000) {
        return foregroundFlag;
      }
      Rect bounds;
      if (!GetWindowRect(window, out bounds)) return foregroundFlag;
      Rect frame;
      if (DwmGetWindowAttribute(window, 9, out frame, Marshal.SizeOf(typeof(Rect))) == 0
          && frame.Right > frame.Left && frame.Bottom > frame.Top) {
        bounds = frame;
      }
      MonitorInfo info = new MonitorInfo();
      info.Size = Marshal.SizeOf(typeof(MonitorInfo));
      IntPtr monitor = MonitorFromWindow(window, 2);
      if (monitor == IntPtr.Zero || !GetMonitorInfo(monitor, ref info)) return foregroundFlag;
      const int tolerance = 2;
      bool fullscreen = bounds.Left <= info.Monitor.Left + tolerance && bounds.Top <= info.Monitor.Top + tolerance
          && bounds.Right >= info.Monitor.Right - tolerance && bounds.Bottom >= info.Monitor.Bottom - tolerance;
      return foregroundFlag | (fullscreen ? 1 : 0);
    }

    private static int RunPresence(string[] args) {
      uint ownPid = 0;
      int intervalMs = 1000;
      if (args.Length > 1) uint.TryParse(args[1], out ownPid);
      if (args.Length > 2 && int.TryParse(args[2], out intervalMs)) {
        if (intervalMs < 500) intervalMs = 500;
        if (intervalMs > 60000) intervalMs = 60000;
      } else {
        intervalMs = 1000;
      }
      EnableDpiAwareness();
      StringBuilder classNameBuf = new StringBuilder(256);
      while (true) {
        string line;
        try {
          int sample = ReadPresence(ownPid, classNameBuf);
          string fullscreen = (sample & 1) != 0 ? "true" : "false";
          string foregroundChanged = (sample & 2) != 0 ? "true" : "false";
          line = "{\"fullscreen\":" + fullscreen + ",\"foregroundChanged\":" + foregroundChanged + "}";
        } catch {
          line = "{\"fullscreen\":false}";
        }
        try {
          Console.Out.WriteLine(line);
          Console.Out.Flush();
        } catch (IOException) {
          return 0;
        }
        Thread.Sleep(intervalMs);
      }
    }

    private static int RunFocus(string[] args) {
      for (int i = 1; i < args.Length; i++) {
        int pid;
        if (!int.TryParse(args[i], out pid) || pid <= 0) continue;
        try {
          using (Process p = Process.GetProcessById(pid)) {
            IntPtr h = p.MainWindowHandle;
            if (h != IntPtr.Zero) {
              if (IsIconic(h)) ShowWindowAsync(h, 9);
              SetForegroundWindow(h);
              SwitchToThisWindow(h, true);
              Console.Out.WriteLine("ok|" + pid);
              return 0;
            }
          }
        } catch {}
      }
      Console.Out.WriteLine("none");
      return 0;
    }

    private static string QueryCommandLine(uint pid) {
      IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (hProc == IntPtr.Zero) return "";
      IntPtr buf = IntPtr.Zero;
      try {
        uint size = 1024;
        for (int attempt = 0; attempt < 3; attempt++) {
          buf = Marshal.AllocHGlobal((int)size);
          uint needed;
          int status = NtQueryInformationProcess(hProc, ProcessCommandLineInformation, buf, size, out needed);
          uint ustatus = (uint)status;
          if (status == 0) {
            UnicodeString us = (UnicodeString)Marshal.PtrToStructure(buf, typeof(UnicodeString));
            if (us.Length == 0 || us.Buffer == IntPtr.Zero) return "";
            return Marshal.PtrToStringUni(us.Buffer, us.Length / 2) ?? "";
          }
          Marshal.FreeHGlobal(buf);
          buf = IntPtr.Zero;
          if ((ustatus == STATUS_INFO_LENGTH_MISMATCH || ustatus == STATUS_BUFFER_TOO_SMALL || ustatus == STATUS_BUFFER_OVERFLOW)
              && needed > size && needed <= 1024 * 1024) {
            size = needed + 64;
            continue;
          }
          return "";
        }
        return "";
      } catch {
        return "";
      } finally {
        if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
        CloseHandle(hProc);
      }
    }

    private struct ProcNode {
      public uint ParentPid;
      public string ExeName;
    }

    private static int RunPidWalk(string[] args) {
      uint startPid = 0;
      int maxDepth = 10;
      if (args.Length < 2 || !uint.TryParse(args[1], out startPid) || startPid == 0) return 0;
      if (args.Length > 2 && int.TryParse(args[2], out maxDepth)) {
        if (maxDepth < 1) maxDepth = 1;
        if (maxDepth > 64) maxDepth = 64;
      } else {
        maxDepth = 10;
      }

      Dictionary<uint, ProcNode> table = new Dictionary<uint, ProcNode>();
      IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 1;
      try {
        ProcessEntry32W entry = new ProcessEntry32W();
        entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32W));
        if (Process32FirstW(snap, ref entry)) {
          do {
            table[entry.th32ProcessID] = new ProcNode {
              ParentPid = entry.th32ParentProcessID,
              ExeName = entry.szExeFile ?? ""
            };
          } while (Process32NextW(snap, ref entry));
        }
      } finally {
        CloseHandle(snap);
      }

      uint cur = startPid;
      HashSet<uint> visited = new HashSet<uint>();
      for (int i = 0; i < maxDepth; i++) {
        if (cur == 0 || !visited.Add(cur)) break;
        ProcNode node;
        if (!table.TryGetValue(cur, out node)) break;
        string cmd = QueryCommandLine(cur).Replace('\r', ' ').Replace('\n', ' ');
        Console.Out.WriteLine(cur + "|" + node.ExeName + "|" + cmd);
        if (node.ParentPid == 0 || node.ParentPid == cur) break;
        cur = node.ParentPid;
      }
      return 0;
    }
  }
}
