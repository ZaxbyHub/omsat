using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class QualificationProcess : IDisposable
{
    private IntPtr job;
    private IntPtr process;
    public int Id { get; }

    public QualificationProcess(string executable, string arguments, string cwd)
    {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Error("CreateJobObject");

        IntPtr attributes = IntPtr.Zero;
        IntPtr jobList = IntPtr.Zero;
        bool initialized = false;
        try
        {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000 | 0x200 | 0x8; // kill on close, job memory, active processes
            limits.Basic.ActiveProcessLimit = 48;
            limits.JobMemoryLimit = new UIntPtr(3UL * 1024 * 1024 * 1024);
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<ExtendedLimits>()))
                throw Error("SetInformationJobObject");

            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            if (bytes == IntPtr.Zero) throw Error("Size process attributes");
            attributes = Marshal.AllocHGlobal(bytes);
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes))
                throw Error("InitializeProcThreadAttributeList");
            initialized = true;
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            if (!UpdateProcThreadAttribute(attributes, 0, new UIntPtr(0x0002000Du), jobList,
                    new UIntPtr((uint)IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                throw Error("Set process job list");

            var startup = new StartupInfoEx();
            startup.Startup.Size = (uint)Marshal.SizeOf<StartupInfoEx>();
            startup.Attributes = attributes;
            var commandLine = new StringBuilder("\"" + executable + "\" " + arguments);
            if (!CreateProcess(executable, commandLine, IntPtr.Zero, IntPtr.Zero, false,
                    0x00080000, IntPtr.Zero, cwd, ref startup, out var spawned))
                throw Error("CreateProcess with owned job");
            process = spawned.Process;
            Id = checked((int)spawned.ProcessId);
            CloseHandle(spawned.Thread);
        }
        catch
        {
            if (process != IntPtr.Zero) CloseHandle(process);
            CloseHandle(job);
            throw;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
        }
    }

    public bool Exited
    {
        get
        {
            uint result = WaitForSingleObject(process, 0);
            if (result == 0) return true;
            if (result == 258) return false;
            throw Error("WaitForSingleObject");
        }
    }

    public uint ExitCode
    {
        get
        {
            if (!GetExitCodeProcess(process, out uint value)) throw Error("GetExitCodeProcess");
            return value;
        }
    }

    public uint Active
    {
        get
        {
            if (!QueryInformationJobObject(job, 1, out var value, (uint)Marshal.SizeOf<Accounting>(),
                    IntPtr.Zero))
                throw Error("QueryInformationJobObject");
            return value.ActiveProcesses;
        }
    }

    public void Dispose()
    {
        if (job == IntPtr.Zero) return;
        try
        {
            if (Active != 0 && !TerminateJobObject(job, 1))
                throw Error("TerminateJobObject");
            var deadline = Stopwatch.StartNew();
            while (Active != 0 || !Exited)
            {
                if (deadline.Elapsed.TotalSeconds >= 10)
                    throw new InvalidOperationException("Owned process job did not empty within 10 seconds.");
                Thread.Sleep(50);
            }
        }
        finally
        {
            CloseHandle(job);
            CloseHandle(process);
            job = IntPtr.Zero;
            process = IntPtr.Zero;
        }
    }

    private static Win32Exception Error(string operation)
    {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code, operation + " failed: " + new Win32Exception(code).Message);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public uint Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr ReservedPointer, StdInput, StdOutput, StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessUserTime, PerJobUserTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperations, WriteOperations, OtherOperations;
        public ulong ReadBytes, WriteBytes, OtherBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info,
        uint length, IntPtr resultLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, UIntPtr attribute,
        IntPtr value, UIntPtr valueSize, IntPtr previous, IntPtr returned);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string executable, StringBuilder commandLine,
        IntPtr processSecurity, IntPtr threadSecurity, bool inheritHandles, uint flags,
        IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo spawned);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
}
