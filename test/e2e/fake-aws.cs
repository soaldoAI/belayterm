// The stand-in `aws` for the Windows UI test (native.mjs), the same as the shell script that
// desktop.sh writes for Linux: one EC2 instance, stopped, and a log of every call so the
// scenario can check belayterm asked nothing it should not have. It never reaches AWS.
//
// It is a real .exe because belayterm runs `aws` without a shell, and on Windows that finds
// only .exe and .com files on PATH, never a .cmd. native.mjs compiles it with the C# compiler
// that ships with Windows' .NET Framework, so it adds no dependency.
using System;
using System.IO;

class FakeAws
{
    static int Main(string[] args)
    {
        string log = Environment.GetEnvironmentVariable("BT_AWS_LOG");
        string state = Environment.GetEnvironmentVariable("BT_AWS_STATE");
        string line = string.Join(" ", args);
        if (log != null) File.AppendAllText(log, line + "\n");
        if (args.Length >= 1 && args[0] == "--version")
        {
            Console.WriteLine("aws-cli/2.0.0 fake");
            return 0;
        }
        string now = state != null && File.Exists(state) ? File.ReadAllText(state).Trim() : "stopped";
        if (args.Length >= 2 && args[0] == "ec2")
        {
            switch (args[1])
            {
                case "describe-instances":
                    Console.WriteLine(now);
                    return 0;
                case "start-instances":
                    File.WriteAllText(state, "running");
                    Console.WriteLine("pending");
                    return 0;
                case "stop-instances":
                    File.WriteAllText(state, "stopped");
                    Console.WriteLine("stopping");
                    return 0;
            }
        }
        Console.Error.WriteLine("fake aws: not supported: " + line);
        return 1;
    }
}
