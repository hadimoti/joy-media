/** AST for the restricted expression grammar (§20.3). No loop/function-definition node exists. */

export type BinaryOperator =
  '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||';

export type UnaryOperator = '-' | '!';

export type ExpressionNode =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'identifier'; readonly name: string }
  | { readonly kind: 'unary'; readonly op: UnaryOperator; readonly operand: ExpressionNode }
  | {
      readonly kind: 'binary';
      readonly op: BinaryOperator;
      readonly left: ExpressionNode;
      readonly right: ExpressionNode;
    }
  | {
      readonly kind: 'ternary';
      readonly condition: ExpressionNode;
      readonly whenTrue: ExpressionNode;
      readonly whenFalse: ExpressionNode;
    }
  | { readonly kind: 'call'; readonly callee: string; readonly args: readonly ExpressionNode[] };

/** Total node count in the tree (used for the size limit). */
export function countNodes(node: ExpressionNode): number {
  const pending: ExpressionNode[] = [node];
  let count = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    count += 1;
    switch (current.kind) {
      case 'unary':
        pending.push(current.operand);
        break;
      case 'binary':
        pending.push(current.left, current.right);
        break;
      case 'ternary':
        pending.push(current.condition, current.whenTrue, current.whenFalse);
        break;
      case 'call':
        for (const argument of current.args) pending.push(argument);
        break;
      case 'number':
      case 'boolean':
      case 'string':
      case 'identifier':
        break;
    }
  }
  return count;
}
