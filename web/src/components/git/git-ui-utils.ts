export function gitStatusColor(status: string): string {
  switch (status) {
    case "M":
      return "text-warning";
    case "A":
    case "?":
      return "text-success";
    case "D":
    case "U":
      return "text-destructive";
    default:
      return "text-primary";
  }
}
