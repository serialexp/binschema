package runtime

import (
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
	sizes []map[string]*FieldSize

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

	// CompressionDict maps encoded values to where they were first written, for the
	// back_references that follow. The contexts of one encode share it.
	CompressionDict map[string]int

	// inFull tells that no back_reference is written, and every value in full.
	inFull bool

	// measuring tells that the output is only measured, possibly before all that comes
	// before it in the message is known.
	measuring bool
}

// FieldSize is the encoded size of a field, which is measured once something asks for it.
type FieldSize struct {
	measure     func() (uint64, error)
	placed      bool // Whether it depends on what comes before the field in the message
	size        uint64
	measured    bool
	provisional bool // Whether the size is of a trial run
	measuring   bool
	used        bool // Whether a length in the message has this size
}

// NewFieldSize creates the size of a field that is the same wherever the field is.
func NewFieldSize(measure func() (uint64, error)) *FieldSize {
	return &FieldSize{measure: measure}
}

// NewPlacedFieldSize creates the size of a field that depends on where the field is. What
// counts is the size it is written with, which Written has to tell.
func NewPlacedFieldSize(measure func() (uint64, error)) *FieldSize {
	return &FieldSize{measure: measure, placed: true}
}

// Get tells the size to a length that is encoded with the context ctx. The value
// whileMeasuring stands in for the size if this is asked to measure that size.
func (f *FieldSize) Get(ctx *EncodingContext, whileMeasuring int) (uint64, error) {
	trial := ctx != nil && ctx.measuring
	if !f.measured || f.provisional && !trial {
		if f.measuring {
			if whileMeasuring == NotMeasurable {
				return 0, errMeasuresItself()
			}
			return uint64(whileMeasuring), nil
		}
		f.measuring = true
		size, err := f.measure()
		f.measuring = false
		if err != nil {
			return 0, err
		}
		f.size, f.measured, f.provisional = size, true, f.placed && trial
	}
	if !trial {
		f.used = true
	}
	return f.size, nil
}

// Starts tells that the field comes next, and may hold its own length behind something that
// it writes.
func (f *FieldSize) Starts(ctx *EncodingContext) error {
	if f.provisional {
		f.measured = false
	}
	_, err := f.Get(ctx.Measuring(), 0)
	f.provisional = false
	return err
}

// Written tells that the field is written, with this many bits. It fails when a length
// before the field says otherwise.
func (f *FieldSize) Written(bits int) error {
	size := uint64(bits+7) / 8
	if f.used && f.size != size {
		return errSizeChanged("a field", f.size, size)
	}
	f.size, f.measured, f.provisional = size, true, false
	return nil
}

// NotMeasurable is for a length of variable width, which cannot measure something that
// it is a part of.
const NotMeasurable = -1

// HeldContent is a field that is encoded to measure it. What that wrote is kept, to be written
// after the length: encoding the field again would double the work at every level of nesting.
type HeldContent struct {
	encode  func() (*BitStreamEncoder, error)
	content *BitStreamEncoder
}

// NewHeldContent creates the content of a field that encode writes to an encoder of its own.
func NewHeldContent(encode func() (*BitStreamEncoder, error)) *HeldContent {
	return &HeldContent{encode: encode}
}

// Size tells how many bytes the field takes.
func (h *HeldContent) Size() (uint64, error) {
	if h.content == nil {
		content, err := h.encode()
		if err != nil {
			return 0, err
		}
		h.content = content
	}
	return uint64(h.content.ContentSize()), nil
}

// Content is what the field takes in the message, or nil if nothing asked for its size.
func (h *HeldContent) Content() *BitStreamEncoder {
	return h.content
}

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
	array    *TrackedArray
	index    int
}

// Size tells the encoded size of an item of an array with MeasureItems, for a length that
// is encoded with the context ctx. The value whileMeasuring is as for FieldSize.Get.
func (item TrackedItem) Size(ctx *EncodingContext, whileMeasuring int) (uint64, error) {
	return item.array.sizes.get(item.index, ctx.IsMeasuring(), whileMeasuring)
}

// itemSizes has the encoded sizes of the items of an array, for items whose size depends on
// where they are. They are measured together, in order, when something asks for the first
// one. What counts is the size that an item is written with.
type itemSizes struct {
	measure     func() (*BitStreamEncoder, error)
	sizes       []uint64 // Of the first items, as many as are known
	used        []bool   // Of which items a length in the message has the size
	written     int      // How many of the items are in the message
	provisional bool     // Whether the sizes of the others are of a trial run
	measuring   bool
}

func (s *itemSizes) isKnown(index int, trial bool) bool {
	return index < s.written || index < len(s.sizes) && (trial || !s.provisional)
}

func (s *itemSizes) get(index int, trial bool, whileMeasuring int) (uint64, error) {
	if !s.isKnown(index, trial) {
		if s.measuring {
			if whileMeasuring == NotMeasurable {
				return 0, errMeasuresItself()
			}
			return uint64(whileMeasuring), nil
		}
		if err := s.measureAll(trial); err != nil {
			return 0, err
		}
		if index >= len(s.sizes) {
			return 0, NewErrorf(ErrorInvalidValue, "an array ends before item %d, which a length measures", index)
		}
	}
	if !trial {
		for len(s.used) <= index {
			s.used = append(s.used, false)
		}
		s.used[index] = true
	}
	return s.sizes[index], nil
}

func (s *itemSizes) measureAll(trial bool) error {
	s.sizes = s.sizes[:s.written]
	s.measuring = true
	_, err := s.measure()
	s.measuring = false
	s.provisional = trial
	return err
}

// ItemsStart tells that the items come next, and may hold the size of one behind something
// that they write.
func (ctx *EncodingContext) ItemsStart() error {
	array := ctx.CurrentArray.array
	if array == nil || array.sizes == nil || ctx.measuring || array.sizes.isKnown(0, false) {
		return nil
	}
	return array.sizes.measureAll(false)
}

// ItemWritten tells that the current item is written, with this many bits. It fails when a
// length before it says otherwise.
func (ctx *EncodingContext) ItemWritten(bits int) error {
	array := ctx.CurrentArray.array
	if array == nil || array.sizes == nil {
		return nil
	}
	s, index, size := array.sizes, ctx.CurrentArray.index, uint64(bits+7)/8
	if ctx.measuring {
		if s.measuring && index >= s.written {
			s.sizes = append(s.sizes[:index], size)
		}
		return nil
	}
	if index < len(s.used) && s.used[index] && s.sizes[index] != size {
		return errSizeChanged("an item of an array", s.sizes[index], size)
	}
	if index < len(s.sizes) {
		s.sizes[index] = size
	} else {
		s.sizes = append(s.sizes, size)
	}
	s.written = index + 1
	return nil
}

func errMeasuresItself() error {
	return NewErrorf(ErrorInvalidValue, "a length of variable width measures something that it is a part of")
}

func errSizeChanged(what string, expected, actual uint64) error {
	return NewErrorf(ErrorInvalidValue, "a length says that %s takes %d bytes, but with what is written in between it takes %d", what, expected, actual)
}

// TrackedArray lists the items of an array by their type.
type TrackedArray struct {
	name  string
	items map[string][]TrackedItem
	outer *TrackedArray
	count int
	sizes *itemSizes // Nil if nothing asks for a size that depends on where an item is
}

// MeasureItems makes the array tell the sizes of its items. The function encodes the array
// with a context for measuring.
func (a *TrackedArray) MeasureItems(encode func() (*BitStreamEncoder, error)) {
	a.sizes = &itemSizes{measure: encode}
}

// Add lists the next item, which is of type itemType.
func (a *TrackedArray) Add(itemType string, position int, value interface{}) {
	a.items[itemType] = append(a.items[itemType], TrackedItem{Position: position, Value: value, array: a, index: a.count})
	a.count++
}

// NewEncodingContext creates an empty encoding context.
func NewEncodingContext() *EncodingContext {
	return &EncodingContext{CompressionDict: make(map[string]int)}
}

// Measuring creates the context for encoding a value only to know its size. The
// offsets that this records for back_references are not those of the message.
func (ctx *EncodingContext) Measuring() *EncodingContext {
	if ctx == nil {
		ctx = NewEncodingContext()
	}
	measuring := *ctx
	measuring.CompressionDict = maps.Clone(ctx.CompressionDict)
	measuring.measuring = true
	return &measuring
}

// IsMeasuring tells that the output is only measured, possibly before all that comes before
// it in the message is known.
func (ctx *EncodingContext) IsMeasuring() bool {
	return ctx != nil && ctx.measuring
}

// OnlySizes tells that only the number of bytes matters, so that lengths of a fixed width need
// no value. What back_references are looked up by is measured too, but has to be exact.
func (ctx *EncodingContext) OnlySizes() bool {
	return ctx != nil && ctx.measuring && !ctx.inFull
}

// IsInFull tells that no back_reference is written, and every value in full.
func (ctx *EncodingContext) IsInFull() bool {
	return ctx != nil && ctx.inFull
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

// SetField gives the value of a field of the struct this context was extended with.
func (ctx *EncodingContext) SetField(path string, value interface{}) {
	ctx.Parents[len(ctx.Parents)-1][path] = value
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
	return 0, NewErrorf(ErrorSchemaMismatch, "no struct %d levels up has a field '%s'", levelsUp, fieldName)
}

// SetFieldSize gives the size of a field of the struct this context was extended with.
func (ctx *EncodingContext) SetFieldSize(path string, size *FieldSize) {
	last := len(ctx.sizes) - 1
	if ctx.sizes[last] == nil {
		ctx.sizes[last] = make(map[string]*FieldSize)
	}
	ctx.sizes[last][path] = size
}

// ParentLength tells what a length_of field holds for a field of the struct N levels up:
// its encoded size if it has a type of its own or is a union, or else what LengthOf gives.
// The value whileMeasuring stands in for the size if this is asked to measure that size.
func (ctx *EncodingContext) ParentLength(levelsUp int, path, encoding string, whileMeasuring int) (uint64, error) {
	if ctx != nil && levelsUp >= 1 && levelsUp <= len(ctx.sizes) {
		if field := ctx.sizes[len(ctx.sizes)-levelsUp][path]; field != nil {
			return field.Get(ctx, whileMeasuring)
		}
	}
	return ctx.ParentText(levelsUp, path, encoding)
}

// SummedSize tells what a sum_of_sizes field counts of a field of the struct N levels up:
// the bytes of what it holds, or its encoded size if it has a type of its own or is a union.
func (ctx *EncodingContext) SummedSize(levelsUp int, path string) (uint64, error) {
	if ctx != nil && levelsUp >= 1 && levelsUp <= len(ctx.sizes) {
		sizes := ctx.sizes[len(ctx.sizes)-levelsUp]
		if field := sizes[path+":content"]; field != nil {
			return field.Get(ctx, 0)
		}
		if field := sizes[path]; field != nil {
			return field.Get(ctx, 0)
		}
	}
	return 0, NewErrorf(ErrorSchemaMismatch, "no struct %d levels up has a field '%s'", levelsUp, path)
}

// ParentText is LengthOf a field of the struct N levels up, also if it has a type of its own.
func (ctx *EncodingContext) ParentText(levelsUp int, path, encoding string) (uint64, error) {
	value, ok := ctx.GetParentField(levelsUp, path)
	if !ok {
		return 0, NewErrorf(ErrorSchemaMismatch, "no struct %d levels up has a field '%s'", levelsUp, path)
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

// SizeAt gives the encoded size of a value that starts at this byte of the message. That
// matters for values with padding in them. A union without a value has no size.
func SizeAt(value any, start int) (int, error) {
	switch sized := value.(type) {
	case interface {
		CalculateSizeAt(start int) (int, error)
	}:
		return sized.CalculateSizeAt(start)
	case interface{ CalculateSize() (int, error) }:
		return sized.CalculateSize()
	}
	return 0, NewErrorf(ErrorInvalidValue, "cannot measure a union that holds %T", value)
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
		return nil, NewErrorf(ErrorInvalidValue, "no struct around this one has an array '%s'", arrayName)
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
		return TrackedItem{}, NewErrorf(ErrorInvalidValue, "corresponding selector on '%s' used outside of an array", arrayName)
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
		return TrackedItem{}, NewErrorf(ErrorInvalidValue, "corresponding<%s> selector: index %d out of bounds ('%s' has %d of them)", itemType, index, arrayName, len(items))
	}
	return items[index], nil
}

// LengthOf tells what a length_of field holds for a value that is not encoded
// for it: the number of items, or of bytes in a string of that encoding, or an
// integer itself. A field that is not there has length zero.
func LengthOf(value interface{}, encoding string) (uint64, error) {
	if value == nil {
		return 0, nil // a field that is not written
	}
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
		if v.Int() < 0 {
			return 0, NewErrorf(ErrorInvalidValue, "a length_of a number cannot be negative, got %d", v.Int())
		}
		return uint64(v.Int()), nil
	}
	return 0, NewErrorf(ErrorInvalidValue, "a %T has no length", value)
}

// RecordedOffset tells where these bytes, an encoded value, were written before.
func (ctx *EncodingContext) RecordedOffset(encoded []byte) (int, bool) {
	if ctx == nil {
		return 0, false
	}
	offset, ok := ctx.CompressionDict[string(encoded)]
	return offset, ok
}

// RecordedDistance tells how far before the end of a pointer of size bytes, written
// next with encoder, these bytes were written. It is not negative: a value that is
// only measured may seem to come before its target.
func (ctx *EncodingContext) RecordedDistance(encoded []byte, encoder *BitStreamEncoder, size int) (int, bool) {
	offset, ok := ctx.RecordedOffset(encoded)
	if !ok {
		return 0, false
	}
	return max(0, ctx.ByteOffset+encoder.CompletedBytes()+size-offset), true
}

// RecordValue tells that these bytes are written next with encoder, for the
// back_references that follow. If they were written before, those keep pointing there.
func (ctx *EncodingContext) RecordValue(encoded []byte, encoder *BitStreamEncoder) {
	if _, ok := ctx.RecordedOffset(encoded); !ok {
		ctx.RecordLatestValue(encoded, encoder)
	}
}

// RecordLatestValue is RecordValue for back_references that point to the latest place.
// A value that starts in the middle of a byte has no offset to point to.
func (ctx *EncodingContext) RecordLatestValue(encoded []byte, encoder *BitStreamEncoder) {
	if ctx == nil || ctx.inFull || encoder.bitOffset != 0 {
		return
	}
	if ctx.CompressionDict == nil {
		ctx.CompressionDict = make(map[string]int)
	}
	ctx.CompressionDict[string(encoded)] = ctx.ByteOffset + encoder.CompletedBytes()
}

// EncodeInFull gives what RecordValue and RecordedOffset know a value by: its bytes
// without any back_reference in it. Those of a value inside such a value are not needed,
// and there are none: that would take twice as many steps for every level.
func (ctx *EncodingContext) EncodeInFull(encode func(*EncodingContext) ([]byte, error)) ([]byte, error) {
	if ctx != nil && ctx.inFull {
		return nil, nil
	}
	inFull := ctx.Measuring()
	inFull.CompressionDict = nil
	inFull.ByteOffset = 0
	inFull.inFull = true
	return encode(inFull)
}
