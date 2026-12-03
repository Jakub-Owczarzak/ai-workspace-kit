# Rule: name what is on the screen in the markup

Only for projects with a user interface. Tests, screen readers and the interaction check find elements by role and
name; an unmarked element is invisible to them.

- **Use the platform's own element first** (`<button>`, `<a href>`, `<table>`, `<th>`). Add a role only where no such
  element is used.
- **Tables:** the container is `table`, each line `row`, each column title `columnheader`, each value `cell`. A
  sortable title holds a `button`, and the sorted `columnheader` carries `aria-sort`.
- **Tabs:** the strip is `tablist`, each choice is `tab`, and the chosen one has `aria-selected`.
- **Controls:** whatever does something on press is a `button`; whatever goes somewhere is a `link`. Plain text must
  not look pressable (pointer or text cursor, hover style) unless it is.
- **Names:** every control has a visible text or an `aria-label`, from the translation keys when the project has them.
- **Scope:** apply this to what you write or touch; do not retrofit untouched screens unasked.
<!-- wk:if stack.expo-react-native -->
- **React Native:** set these with the `role` prop (`accessibilityRole` has no table roles). Check that the installed
  version's `Role` type lists a role before using it. On the web they become `div` elements carrying that role.
<!-- wk:endif -->
