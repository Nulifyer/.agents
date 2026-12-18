using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[assembly: System.Runtime.CompilerServices.TypeForwardedTo(typeof(System.Uri))]

namespace Peek.Fixture
{
    public class Shape
    {
        public const int Sides = 4;
        public static readonly string Kind = "shape";
        protected double area;
        private int hidden;

        public Shape() { }
        public Shape(double area) { this.area = area; }

        public string Name { get; set; }
        public int Count { get; private set; }
        public event EventHandler Changed;

        public int Add(int a, int b) => a + b;
        public double Add(double a, double b, out bool overflow) { overflow = false; return a + b; }
        public virtual void Scale(ref double factor, in int times) { area *= factor * times; Changed?.Invoke(this, EventArgs.Empty); }
        protected internal static List<string> Names(Dictionary<string, int[]> map) => new List<string>(map.Keys);
        internal int Secret() => hidden;

        public class Inner
        {
            public T Echo<T>(T value) where T : class => value;
        }

        private class Hidden { }
    }

    public struct Point
    {
        public int X;
        public int Y;
    }

    public interface IBox<T>
    {
        T Value { get; }
    }

    public sealed class Box<T> : IBox<T>
    {
        public T Value { get; }
        public Box(T value) { Value = value; }
        public KeyValuePair<string, T>? Pair(int? index) => null;
    }

    public enum Color { Red, Green }

    public delegate int Mapper(int x);

    internal static class Native
    {
        [DllImport("libc", EntryPoint = "getpid")]
        internal static extern int GetPid();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern unsafe int GetTempPathW(int length, char* buffer);
    }

    public static class Api
    {
        public static int Pid() => Native.GetPid();
    }
}
