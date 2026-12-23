package runtime

import (
	"fmt"
	"maps"
	"reflect"
)

// EncodingContext holds what the encoder of a value takes from the values around
// it. Types that need nothing from it are encoded without one.
type EncodingContext struct {
	// Parents holds the enclosing structs for ../field references, outermost
	// first. Each entry has the fields that some reference in the schema names.
	Parents []map[string]interface{}

	// positions has, for each of the Parents, where those of its fields start in the
	// output that a position_of with a ../ path points to.
	positions []map[string]int

	// sizes has, for each of the Parents, how to tell the encoded size of those of its
	// fields that a length_of with a ../ path measures.
	sizes []map[string]*fieldSize

	// ArrayName is the name of the field that is being encoded, if its type is an
	// array that selectors look items up in.
	ArrayName string

	// CurrentArray is the innermost array whose items are being encoded, for
	// corresponding<Type> correlations. Nil outside of such arrays.
	CurrentArray *ArrayIteration

	// arrays has the arrays of the enclosing structs that selectors look items
	// up in, the closest first.
	arrays *TrackedArray

	// ByteOffset is where the value starts in the whole output. It is kept only
	// for values that hold something a back_reference or position_of can point to.
	ByteOffset int

	// CompressionDict maps serialized values to their byte offsets for back_reference compression.
	// When a value is first encoded, its offset is recorded. Subsequent references can use
	// compression pointers (like DNS name compression) instead of re-encoding the value.
	// Shared across all contexts to enable cross-encoder compression.
	CompressionDict map[string]int
}

// fieldSize is the encoded size of a field, which is measured once something asks for it.
type fieldSize struct {
	measure   func() (uint64, error)
	size      uint64
	measured  bool
	measuring bool
}

// NotMeasurable is for a length of variable width, which cannot measure something that
// it is a part of.
const NotMeasurable = -1

// ArrayIteration tells which item of an array is being encoded.
type ArrayIteration struct {
	array      *TrackedArray // Nil if no selector looks into this array
	index      int
	occurrence int // How many items of the same type come before it
	seen       map[reflect.Type]int
}

// NextItem goes to the next item. In an array of a union, item is that item, whose
// type is counted; nil stands for an item of an array of one type.
func (a *ArrayIteration) NextItem(item interface{}) {
	a.index++
	if item == nil {
		a.occurrence = a.index
		return
	}
	if a.seen == nil {
		a.seen = make(map[reflect.Type]int)
	}
	itemType := reflect.TypeOf(item)
	a.occurrence = a.seen[itemType]
	a.seen[itemType]++
}

// TrackedItem is an item of an array that a selector can pick.
type TrackedItem struct {
	Position int         // Where it starts, if a position_of can ask for that
	Value    interface{} // A pointer to it
}

// TrackedArray lists the items of an array by their type.
type TrackedArray struct {
	name  string
	items map[string][]TrackedItem
	outer *TrackedArray
}

// Add lists the next item, which is of type itemType.
func (a *TrackedArray) Add(itemType string, position int, value interface{}) {
	a.items[itemType] = append(a.items[itemType], TrackedItem{Position: position, Value: value})
}

// NewEncodingContext creates an empty encoding context.
func NewEncodingContext() *EncodingContext {
	return &EncodingContext{CompressionDict: make(map[string]int)}
}

// Measuring creates the context for encoding a value only to know its size. The
// offsets that this records for back_references are not those of the message.
func (ctx *EncodingContext) Measuring() *EncodingContext {
	if ctx == nil {
		return NewEncodingContext()
	}
	measuring := *ctx
	measuring.CompressionDict = maps.Clone(ctx.CompressionDict)
	return &measuring
}

// ExtendWithParent creates the context for the types nested in a struct with these fields.
func (ctx *EncodingContext) ExtendWithParent(fields map[string]interface{}) *EncodingContext {
	if ctx == nil {
		ctx = NewEncodingContext()
	}
	extended := *ctx
	// The full slice expression makes append copy: siblings share the backing array
	extended.Parents = append(ctx.Parents[:len(ctx.Parents):len(ctx.Parents)], fields)
	extended.positions = append(ctx.positions[:len(ctx.positions):len(ctx.positions)], nil)
	extended.sizes = append(ctx.sizes[:len(ctx.sizes):len(ctx.sizes)], nil)
	return &extended
}

// SetFieldPosition tells where a field of the struct this context was extended with starts.
func (ctx *EncodingContext) SetFieldPosition(name string, position int) {
	last := len(ctx.positions) - 1
	if ctx.positions[last] == nil {
		ctx.positions[last] = make(map[string]int)
	}
	ctx.positions[last][name] = position
}

// GetParentFieldPosition tells where a field of the struct N levels up starts.
func (ctx *EncodingContext) GetParentFieldPosition(levelsUp int, fieldName string) (int, error) {
	if ctx != nil && levelsUp >= 1 && levelsUp <= len(ctx.positions) {
		if position, ok := ctx.positions[len(ctx.positions)-levelsUp][fieldName]; ok {
			return position, nil
		}
	}
	return 0, fmt.Errorf("no struct %d levels up has a field '%s'", levelsUp, fieldName)
}

// SetFieldSize tells how to measure a field of the struct this context was extended with.
func (ctx *EncodingContext) SetFieldSize(path string, measure func() (uint64, error)) {
	last := len(ctx.sizes) - 1
	if ctx.sizes[last] == nil {
		ctx.sizes[last] = make(map[string]*fieldSize)
	}
	ctx.sizes[last][path] = &fieldSize{measure: measure}
}

// ParentLength tells what a length_of field holds for a field of the struct N levels up:
// its encoded size if it has a type of its own or is a union, or else what LengthOf gives.
// The value whileMeasuring stands in for the size if this is asked to measure that size.
func (ctx *EncodingContext) ParentLength(levelsUp int, path, encoding string, whileMeasuring int) (uint64, error) {
	if ctx != nil && levelsUp >= 1 && levelsUp <= len(ctx.sizes) {
		if field := ctx.sizes[len(ctx.sizes)-levelsUp][path]; field != nil {
			if field.measured {
				return field.size, nil
			}
			if field.measuring {
				if whileMeasuring == NotMeasurable {
					return 0, NewErrorf(ErrorInvalidValue, "a length of variable width measures something that it is a part of")
				}
				return uint64(whileMeasuring), nil
			}
			field.measuring = true
			size, err := field.measure()
			field.measuring = false
			if err != nil {
				return 0, err
			}
			field.size, field.measured = size, true
			return size, nil
		}
	}
	return ctx.ParentText(levelsUp, path, encoding)
}

// ParentText is LengthOf a field of the struct N levels up, also if it has a type of its own.
func (ctx *EncodingContext) ParentText(levelsUp int, path, encoding string) (uint64, error) {
	value, ok := ctx.GetParentField(levelsUp, path)
	if !ok {
		return 0, fmt.Errorf("no struct %d levels up has a field '%s'", levelsUp, path)
	}
	return LengthOf(value, encoding)
}

// EnterArray creates the context for the items of an array. Call NextItem on its
// CurrentArray before each item.
func (ctx *EncodingContext) EnterArray(name string) *EncodingContext {
	extended := *ctx
	extended.CurrentArray = &ArrayIteration{array: ctx.arrayNamed(name), index: -1}
	extended.ArrayName = "" // The items are something else
	return &extended
}

// WithArrayName creates the context for a field whose type is an array that selectors
// look items up in.
func (ctx *EncodingContext) WithArrayName(name string) *EncodingContext {
	extended := *ctx
	extended.ArrayName = name
	return &extended
}

// WithByteOffset creates a new context with an updated byte offset.
func (ctx *EncodingContext) WithByteOffset(offset int) *EncodingContext {
	extended := *ctx
	extended.ByteOffset = offset
	return &extended
}

// TrackArray adds an array of the struct this context was extended with. The
// caller lists its items.
func (ctx *EncodingContext) TrackArray(name string) *TrackedArray {
	ctx.arrays = &TrackedArray{name: name, items: make(map[string][]TrackedItem), outer: ctx.arrays}
	return ctx.arrays
}

// GetParentField retrieves a field value from N levels up in the parent chain.
// levelsUp=1 means the immediate parent, levelsUp=2 means the grandparent, etc.
func (ctx *EncodingContext) GetParentField(levelsUp int, fieldName string) (interface{}, bool) {
	if ctx == nil || len(ctx.Parents) == 0 {
		return nil, false
	}

	idx := len(ctx.Parents) - levelsUp
	if idx < 0 || idx >= len(ctx.Parents) {
		return nil, false
	}

	val, ok := ctx.Parents[idx][fieldName]
	return val, ok
}

// arrayNamed finds the closest array with this name.
func (ctx *EncodingContext) arrayNamed(name string) *TrackedArray {
	if ctx == nil {
		return nil
	}
	for array := ctx.arrays; array != nil; array = array.outer {
		if array.name == name {
			return array
		}
	}
	return nil
}

// ItemsOf gives the items of a type in the closest array with this name.
func (ctx *EncodingContext) ItemsOf(arrayName, itemType string) ([]TrackedItem, error) {
	array := ctx.arrayNamed(arrayName)
	if array == nil {
		return nil, fmt.Errorf("no struct around this one has an array '%s'", arrayName)
	}
	return array.items[itemType], nil
}

// FirstItem finds the item that first<itemType> on an array picks.
func (ctx *EncodingContext) FirstItem(arrayName, itemType string) (TrackedItem, bool) {
	items, _ := ctx.ItemsOf(arrayName, itemType)
	if len(items) == 0 {
		return TrackedItem{}, false
	}
	return items[0], true
}

// LastItem finds the item that last<itemType> on an array picks.
func (ctx *EncodingContext) LastItem(arrayName, itemType string) (TrackedItem, bool) {
	items, _ := ctx.ItemsOf(arrayName, itemType)
	if len(items) == 0 {
		return TrackedItem{}, false
	}
	return items[len(items)-1], true
}

// CorrespondingItem finds the item that corresponding<itemType> on an array picks
// for the item that is being encoded. Within one array the nth item of a type goes
// with the nth item of another; between arrays, items with the same index go together.
func (ctx *EncodingContext) CorrespondingItem(arrayName, itemType string) (TrackedItem, error) {
	if ctx == nil || ctx.CurrentArray == nil {
		return TrackedItem{}, fmt.Errorf("corresponding selector on '%s' used outside of an array", arrayName)
	}
	var items []TrackedItem
	index := ctx.CurrentArray.index
	if array := ctx.arrayNamed(arrayName); array != nil {
		items = array.items[itemType]
		if ctx.CurrentArray.array == array {
			index = ctx.CurrentArray.occurrence
		}
	}
	if index >= len(items) {
		return TrackedItem{}, fmt.Errorf("corresponding<%s> selector: index %d out of bounds ('%s' has %d of them)", itemType, index, arrayName, len(items))
	}
	return items[index], nil
}

// LengthOf tells what a length_of field holds for a value that is not encoded
// for it: the number of items, or of bytes in a string of that encoding, or an
// integer itself. A field that is not there has length zero.
func LengthOf(value interface{}, encoding string) (uint64, error) {
	v := reflect.ValueOf(value)
	for {
		if v.Kind() == reflect.Ptr {
			if v.IsNil() {
				return 0, nil
			}
			v = v.Elem()
		} else if v.Kind() == reflect.Struct && v.FieldByName("Value").IsValid() {
			v = v.FieldByName("Value") // an alias is a struct around what it stands for
		} else {
			break
		}
	}
	switch v.Kind() {
	case reflect.String:
		return uint64(StringSize(v.String(), encoding)), nil
	case reflect.Slice, reflect.Array:
		return uint64(v.Len()), nil
	case reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return v.Uint(), nil
	case reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return uint64(v.Int()), nil
	}
	return 0, fmt.Errorf("a %T has no length", value)
}

// GetCompressionOffset retrieves the byte offset for a serialized value from the compression dictionary.
// Returns the offset and true if found, 0 and false otherwise.
func (ctx *EncodingContext) GetCompressionOffset(valueKey string) (int, bool) {
	if ctx == nil || ctx.CompressionDict == nil {
		return 0, false
	}
	offset, ok := ctx.CompressionDict[valueKey]
	return offset, ok
}

// SetCompressionOffset records a value's byte offset in the compression dictionary.
func (ctx *EncodingContext) SetCompressionOffset(valueKey string, offset int) {
	if ctx == nil {
		return
	}
	if ctx.CompressionDict == nil {
		ctx.CompressionDict = make(map[string]int)
	}
	ctx.CompressionDict[valueKey] = offset
}
